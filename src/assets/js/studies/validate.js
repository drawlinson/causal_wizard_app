// The "Check" pipeline: validates a study's graph + question against its
// dataset, then runs identification. Order follows the old site's
// validate() (identification.py): missing/duplicate treatment-outcome ->
// outcome usability -> treatment group sizes -> covariate cardinality ->
// method-specific identification (CD+PO graph identification, or PDFE
// panel-structure checks).
//
// Variable types are resolved via `resolveType(name)` (study-view.js's
// effectiveVariableType - see its docs), not read directly off the dataset
// schema, so a user's "treat this numeric column as categorical" override
// is respected everywhere a type matters, not just in the diagram.

import { identifyEffect } from "./identify.js";
import { classifierFromSpec } from "../treatment-widget.js";
import { getCompatibleModels, ESTIMAND_TYPE } from "./causal-methods.js";
import { ancestors, descendants, hasCycle, findMediators, findColliders } from "./dag.js";
import { isUnobservedVar, isReservedVarId } from "./variables.js";

function outcomeUsability(outcomeCol, effectiveType) {
  if (!outcomeCol) return { usable: false, cardinality: null };
  if (effectiveType === "numerical") return { usable: true, cardinality: null };
  // categorical: only usable if binary
  return { usable: outcomeCol.uniqueCount === 2, cardinality: outcomeCol.uniqueCount ?? null };
}

function checkTreatmentGroups(treatmentSpec, values) {
  const classify = classifierFromSpec(treatmentSpec);
  let control = 0;
  let treated = 0;
  const total = values.length;
  for (const v of values) {
    const bucket = classify(v);
    if (bucket === "control") control += 1;
    else if (bucket === "treated") treated += 1;
  }
  return { control, treated, total };
}

function checkCovariateCardinality(graph, treatment, outcome, schemaColumns, resolveType) {
  for (const node of graph.nodes) {
    if (node === treatment || node === outcome) continue;
    if (isReservedVarId(node)) continue; // no data to check
    const col = schemaColumns.find((c) => c.name === node);
    if (!col) continue;
    const isCategorical = resolveType ? resolveType(node) === "categorical" : col.type === "categorical" || col.type === "text";
    if (isCategorical && col.uniqueCount > 10) return false;
  }
  return true;
}

/**
 * @param question the study's `question` object (see studies/db.js)
 * @param graph the study's `graph` object ({nodes, edges, variableTypes})
 * @param datasetColumns columnar dataset values, keyed by column name
 * @param datasetSchema the dataset's full-scan schema (from datasets/db.js)
 * @param resolveType (name) => "numerical" | "categorical" - the same
 *   resolution used to drive the diagram/type selectors
 * @param noData true for a diagram-only study (no dataset): every check that
 *   needs data values (outcome cardinality, treatment group sizes, covariate
 *   cardinality) is skipped, and the result also carries a `diagram`
 *   analysis (see analyzeDiagram) for the richer feedback that page shows.
 * @returns {{valid: boolean, issues?: string[], estimands?: object[], groupCounts?: object, diagram?: object}}
 */
export function runCheck({ question, graph, datasetColumns, datasetSchema, resolveType, noData = false }) {
  const { treatment, outcome, method, treatmentSpec, panelData } = question;

  if (!treatment || !outcome) return { valid: false, issues: ["treatment_or_outcome_missing"] };
  if (treatment === outcome) return { valid: false, issues: ["treatment_is_outcome"] };

  if (noData) return runDiagramOnlyCheck({ graph, treatment, outcome, resolveType });

  const schemaColumns = datasetSchema?.columns || [];
  const outcomeCol = schemaColumns.find((c) => c.name === outcome);
  const outcomeEffectiveType = resolveType ? resolveType(outcome) : outcomeCol?.type === "numeric" ? "numerical" : "categorical";
  const { usable: outcomeUsable, cardinality: outcomeCardinality } = outcomeUsability(outcomeCol, outcomeEffectiveType);
  const outcomeType = outcomeEffectiveType === "numerical" ? "numeric" : "categorical";

  const issues = [];
  if (!outcomeUsable) issues.push("excessive_cardinality_outcome");

  // A numeric treatment can be marked "continuous" (see treatment-widget.js
  // - only numeric columns offer that choice) instead of thresholded into
  // Control/Treated groups - in that case there are no groups to validate.
  const isContinuousTreatment = treatmentSpec?.kind === "numeric" && treatmentSpec?.design === "continuous";

  let groupCounts = null;
  if (!isContinuousTreatment) {
    if (!treatmentSpec) {
      issues.push("treatment_group_undefined");
    } else {
      groupCounts = checkTreatmentGroups(treatmentSpec, datasetColumns[treatment]);
      if (groupCounts.control === 0) issues.push("treatment_zero_control");
      if (groupCounts.treated === 0) issues.push("treatment_zero_treated");
      if (groupCounts.control > 0 && groupCounts.treated > 0) {
        const minShare = Math.min(groupCounts.control, groupCounts.treated) / groupCounts.total;
        if (minShare < 0.05) issues.push("class_imbalance");
      }
    }
  }

  if (!checkCovariateCardinality(graph, treatment, outcome, schemaColumns, resolveType)) {
    issues.push("excessive_cardinality");
  }

  if (issues.length > 0) return { valid: false, issues };

  if (method === "pd+fe") {
    return runPanelDataCheck({ panelData, outcomeType, outcomeCardinality });
  }

  const observable = new Set(graph.nodes.filter((n) => !isUnobservedVar(n)));
  const result = identifyEffect(graph, treatment, outcome, observable, { outcomeType, outcomeCardinality });
  if (!result.valid) {
    return { valid: false, issues: [result.issue || "no_valid_estimand", ...(result.extraIssues || [])] };
  }
  return { valid: true, estimands: result.estimands, groupCounts };
}

function runPanelDataCheck({ panelData, outcomeType, outcomeCardinality }) {
  // Entity/time are optional - without them this is just an ordinary
  // regression (no fixed effects), which the notebook handles directly.
  // Repeated entity/time combinations are fine (e.g. several individual
  // units - branches, accounts - sharing the same coarser group/period
  // cell, a standard repeated-cross-section panel design): the notebook's
  // demeaning is a plain groupby-mean, which handles multiple rows per
  // entity and/or per time perfectly well, and entity-clustered SEs are
  // if anything more appropriate with them (that's exactly what
  // clustering corrects for) - so this used to reject that as an error,
  // which was wrong.
  const estimand = {
    type: ESTIMAND_TYPE.FIXED_EFFECTS,
    name: "Fixed Effects",
    variables: panelData.covariates || [],
    models: getCompatibleModels(ESTIMAND_TYPE.FIXED_EFFECTS, { outcomeType, outcomeCardinality }),
  };
  return { valid: true, estimands: [estimand] };
}

/** Check for a study with no dataset: graph identification only. A
 * categorical outcome is assumed to be binary (the only kind a categorical
 * outcome can be, once there is data - see outcomeUsability), so the model
 * list reflects what would be available for data that fits the diagram. */
function runDiagramOnlyCheck({ graph, treatment, outcome, resolveType }) {
  const outcomeIsNumerical = (resolveType ? resolveType(outcome) : "numerical") === "numerical";
  const outcomeType = outcomeIsNumerical ? "numeric" : "categorical";
  const outcomeCardinality = outcomeIsNumerical ? null : 2;

  const diagram = analyzeDiagram(graph, treatment, outcome);
  const observable = new Set(graph.nodes.filter((n) => !isUnobservedVar(n)));
  const result = identifyEffect(graph, treatment, outcome, observable, { outcomeType, outcomeCardinality });
  if (!result.valid) {
    return { valid: false, issues: [result.issue || "no_valid_estimand", ...(result.extraIssues || [])], diagram };
  }
  return { valid: true, estimands: result.estimands, diagram };
}

/**
 * Structural summary of a causal diagram relative to a treatment/outcome
 * pair - pure graph structure, no data needed. Used to give diagram-only
 * studies as much feedback as possible (with or without a successful
 * identification). Safe on cyclic graphs (ancestors/descendants are
 * visited-set traversals).
 *
 * @param graph { nodes: string[], edges: [string, string][] }
 */
export function analyzeDiagram(graph, treatment, outcome) {
  const { nodes, edges } = graph;
  const inGraph = nodes.includes(treatment) && nodes.includes(outcome);
  const others = nodes.filter((n) => n !== treatment && n !== outcome);
  const observed = nodes.filter((n) => !isUnobservedVar(n));
  const unobserved = nodes.filter((n) => isUnobservedVar(n));

  const connected = new Set();
  for (const [a, b] of edges) {
    connected.add(a);
    connected.add(b);
  }
  const isolated = nodes.filter((n) => !connected.has(n));

  const base = {
    inGraph,
    nodeCount: nodes.length,
    edgeCount: edges.length,
    observed,
    unobserved,
    isolated,
    hasCycle: hasCycle(nodes, edges),
  };
  if (!inGraph) return base;

  // Undirected reachability from treatment/outcome: anything outside that
  // component can't affect the estimate either way.
  const neighbours = (n) => edges.filter(([a, b]) => a === n || b === n).map(([a, b]) => (a === n ? b : a));
  const reach = new Set([treatment, outcome]);
  const stack = [treatment, outcome];
  while (stack.length) {
    for (const m of neighbours(stack.pop())) {
      if (!reach.has(m)) {
        reach.add(m);
        stack.push(m);
      }
    }
  }
  const disconnected = others.filter((n) => connected.has(n) && !reach.has(n));

  const treatmentAnc = ancestors(treatment, edges);
  const treatmentDesc = descendants(treatment, edges);
  // Ancestors of the outcome other than via the treatment.
  const outcomeAncNotViaT = ancestors(outcome, edges.filter(([a]) => a !== treatment));
  const outcomeAnc = ancestors(outcome, edges);

  const confounders = others.filter((n) => treatmentAnc.has(n) && outcomeAncNotViaT.has(n) && !treatmentDesc.has(n));
  const mediators = findMediators(treatment, outcome, nodes, edges);
  const colliders = findColliders(nodes, edges, [treatment, outcome]);
  const outcomeParents = edges.filter(([, b]) => b === outcome).map(([a]) => a);
  // Causes of the outcome unrelated to the treatment - optional to include
  // as covariates; they can make an estimate more precise.
  const precisionVariables = outcomeParents.filter(
    (n) => n !== treatment && !treatmentAnc.has(n) && !treatmentDesc.has(n)
  );
  // Caused by the treatment but not on the way to the outcome: adjusting for
  // these is never needed and can bias the estimate.
  const postTreatmentNonMediators = others.filter(
    (n) => treatmentDesc.has(n) && !outcomeAnc.has(n) && n !== outcome
  );

  return {
    ...base,
    disconnected,
    directEdge: edges.some(([a, b]) => a === treatment && b === outcome),
    reverseEdge: edges.some(([a, b]) => a === outcome && b === treatment),
    outcomeCausesTreatment: ancestors(treatment, edges).has(outcome),
    confounders: confounders.filter((n) => !isUnobservedVar(n)),
    unobservedConfounders: confounders.filter((n) => isUnobservedVar(n)),
    mediators,
    colliders,
    precisionVariables,
    postTreatmentNonMediators,
  };
}
