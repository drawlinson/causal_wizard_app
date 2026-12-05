import { StudyStore } from "./studies/db.js";
import { DatasetStore } from "./datasets/db.js";
import { parseFileFull } from "./datasets/parse.js";
import { sniffType } from "./datasets/types.js";
import { computeColumnStats, categoryCounts, sampleRowIndices } from "./datasets/stats.js";
import { renderTreatmentWidget } from "./treatment-widget.js";
import { StudyGraph } from "./studies/graph.js";
import { findMediators, findColliders } from "./studies/dag.js";
import { runCheck } from "./studies/validate.js";
import { issueHtml } from "./studies/issue-messages.js";
import { buildConfig, downloadConfig } from "./studies/config-export.js";
import { ESTIMATOR_ARTICLE_SLUGS } from "./studies/causal-methods.js";
import { isUnobservedVar, isReservedVarId } from "./studies/variables.js";

const SAMPLE_SIZE = 1000;
const TREATMENT_COLOR = "#bfd9ff";
const OUTCOME_COLOR = "#d0fcdc";

// Notebooks live in this same repo's ./notebooks (see ROADMAP.md stage
// 8.6) - these links are wired up now to the path stage 8.6 commits to,
// but won't resolve until that stage actually creates the notebook.
const NOTEBOOKS_REPO = "drawlinson/causal_wizard_app";
const NOTEBOOKS_BRANCH = "main";
const IDENTIFICATION_NOTEBOOK_PATH = "notebooks/01-identification-and-estimation.ipynb";

const state = {
  study: null,
  // True for a diagram-only study (no dataset): variables come from the
  // diagram's own nodes, and nothing that needs data values is shown.
  noData: false,
  dataset: null,
  columns: null,
  columnNames: [],
  schema: null,
  graph: null,
  sampleIndices: null,
  lastCheck: null,
  // checkSignature() at the time lastCheck ran - see updateGraphClasses().
  lastCheckSignature: null,
};

function showError(message) {
  document.getElementById("sv-loading").hidden = true;
  const el = document.getElementById("sv-error");
  el.textContent = message;
  el.hidden = false;
}

function showProgress(message) {
  const el = document.getElementById("sv-loading");
  el.textContent = message;
  el.hidden = false;
}

async function persist() {
  state.study.graph = state.graph.serialize();
  state.study.modifiedAt = Date.now();
  await StudyStore.put(state.study);
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function columnByName(name) {
  return state.schema?.columns.find((c) => c.name === name);
}

/** Variables available as Treatment/Outcome: the dataset's columns, or for
 * a diagram-only study, the observed (non-"u<n>") variables in the diagram. */
function variableNames() {
  if (!state.noData) return state.columnNames;
  if (!state.graph) return [];
  return state.graph.toDagShape().nodes.filter((n) => !isUnobservedVar(n));
}

function numericColumnNames() {
  return state.schema.columns.filter((c) => c.type === "numeric").map((c) => c.name);
}

function getSampleIndices() {
  if (!state.sampleIndices) {
    state.sampleIndices = sampleRowIndices(state.columns, numericColumnNames(), state.schema.rowCount, SAMPLE_SIZE);
  }
  return state.sampleIndices;
}

function sampledColumn(name) {
  return getSampleIndices().map((i) => state.columns[name][i]);
}

async function main() {
  const id = new URLSearchParams(window.location.search).get("id");
  if (!id) return showError("No study specified.");

  const study = await StudyStore.get(id);
  if (!study) return showError("Study not found - it may have been deleted.");
  if (!study.question.variableTypes) study.question.variableTypes = {}; // older records
  state.study = study;

  document.getElementById("sv-name").textContent = study.name;

  if (!study.datasetId) {
    state.noData = true;
    study.question.method = "cd+po"; // the only method that works without data
    applyNoDataLayout();
    document.getElementById("sv-loading").hidden = true;
    document.getElementById("sv-content").hidden = false;
    initGraph();
    render();
    return;
  }

  const dataset = await DatasetStore.get(study.datasetId);
  if (!dataset) return showError("This study's dataset has been deleted. Create a new study with a different dataset.");
  state.dataset = dataset;

  document.getElementById("sv-dataset-link").href = `/data/view/?id=${dataset.id}`;

  showProgress("Reading dataset…");
  let parsed;
  try {
    parsed = await parseFileFull(dataset.fileBlob, {
      onProgress: (n) => showProgress(`Reading dataset… ${n.toLocaleString()} rows so far`),
    });
  } catch (err) {
    console.error(err);
    return showError(`Couldn't parse this dataset: ${err.message}`);
  }
  state.columns = parsed.columns;
  state.columnNames = parsed.columnNames;
  const datasetTypeOverrides = dataset.typeOverrides || {};
  state.schema = {
    rowCount: parsed.rowCount,
    columns: parsed.columnNames.map((name) => {
      const sniff = sniffType(parsed.columns[name]);
      // Respect the dataset page's own type overrides (stage 8.3's Columns
      // tab) as the default here too - without this, the study page was
      // silently re-sniffing from scratch and ignoring them entirely.
      const type = datasetTypeOverrides[name] || sniff.type;
      const stats = computeColumnStats(parsed.columns[name], type);
      // rawType (the un-overridden sniff) is kept separately from the
      // resolved `type` - allowedTypesFor() needs to know whether the
      // underlying data is actually numeric, which a dataset-level
      // override to "categorical" would otherwise hide (e.g. a numeric
      // column deliberately overridden to categorical must still be
      // switchable back to numerical here).
      return { name, type, rawType: sniff.type, isConstant: sniff.isConstant, isNearUnique: sniff.isNearUnique, ...stats };
    }),
  };

  document.getElementById("sv-loading").hidden = true;
  document.getElementById("sv-content").hidden = false;

  initGraph();
  render();
}

/** Hides/adjusts everything that only makes sense with a dataset. */
function applyNoDataLayout() {
  document.getElementById("sv-dataset-link").hidden = true;
  document.getElementById("sv-no-data-note").hidden = false;
  document.getElementById("sv-advanced-options").hidden = true; // effect/test-split only affect estimation
  document.getElementById("sv-treatment-collapse").hidden = true;
  const methodSelect = document.getElementById("sv-method");
  [...methodSelect.options].filter((o) => o.value !== "cd+po").forEach((o) => o.remove());
  document.getElementById("sv-diagram-help").innerHTML = `
    Click empty space to add a variable &mdash; just type its name. Click a
    node to rename it, change its type, or delete it. Switch to "Draw edges"
    and drag from one node to another to connect them; click an edge to
    delete it. Add <b>unobserved</b> variables for anything that matters but
    that you couldn't measure. See
    <a href="/articles/causal-diagram/" target="_blank">How to draw a causal diagram</a>.`;
  document.getElementById("node-modal-name-label").textContent = "Name";
  document.getElementById("node-modal-src-help").hidden = false;
}

// ---------- variable type model ----------
//
// One resolution path, used everywhere a "numerical vs categorical" type
// is needed: the diagram node picker, the treatment/outcome type
// selectors, and the Check pipeline. Priority: an explicit per-study
// override (question.variableTypes, set via any of those three UIs) beats
// the dataset's own sniffed/overridden type (datasets/db.js typeOverrides,
// from stage 8.3's Columns tab), which beats a plain numeric/non-numeric
// guess. Setting a type through any UI updates the same underlying value,
// so they can never drift out of sync with each other.

function datasetTypeToNodeType(datasetType) {
  return datasetType === "numeric" ? "numerical" : "categorical";
}

function allowedTypesFor(name) {
  if (isReservedVarId(name)) return ["numerical", "categorical"];
  const col = columnByName(name);
  if (col && col.rawType !== "numeric") return ["categorical"]; // no numeric data to treat as numerical
  return ["numerical", "categorical"];
}

function effectiveVariableType(name) {
  const override = state.study.question.variableTypes[name];
  const allowed = allowedTypesFor(name);
  if (override && allowed.includes(override)) return override;
  if (isReservedVarId(name)) return "numerical";
  const col = columnByName(name);
  return col ? datasetTypeToNodeType(col.type) : "numerical";
}

/** The one place that changes a variable's type. Updates the study-level
 * override, keeps the diagram node (if any) in sync, and refreshes every
 * bit of UI that shows a type for this variable. */
function setVariableType(name, type, { skipNodeSync = false } = {}) {
  const q = state.study.question;
  const previousEffectiveType = effectiveVariableType(name);
  q.variableTypes[name] = type;
  if (!skipNodeSync) state.graph.setNodeTypeQuiet(name, type);

  if (name === q.treatment) {
    syncTypeSelect(document.getElementById("sv-treatment-type"), name);
    // The treatment-groups widget's editor kind (numeric range vs per-value
    // table) is derived from this type, so a spec built for the other kind
    // no longer applies - drop it and let the widget re-derive a default.
    // Only when the type actually changed, though: this function also runs
    // whenever a diagram node is added/edited (even for an unrelated type,
    // or the treatment node re-saved with its existing type unchanged), and
    // that shouldn't blow away treatment groups the user already set up.
    if (type !== previousEffectiveType) {
      q.treatmentSpec = null;
      updateTreatmentGroupsVisibility();
      renderTreatmentGroupWidget();
    }
  }
  if (name === q.outcome) {
    syncTypeSelect(document.getElementById("sv-outcome-type"), name);
  }
  updateGraphClasses();
  persist();
}

function typeSelectOptionsHtml(name, selected) {
  const allowed = allowedTypesFor(name);
  const effective = allowed.includes(selected) ? selected : allowed[0];
  return allowed
    .map((t) => `<option value="${t}" ${t === effective ? "selected" : ""}>${t === "numerical" ? "Numerical" : "Categorical"}</option>`)
    .join("");
}

function syncTypeSelect(select, name) {
  select.innerHTML = typeSelectOptionsHtml(name, effectiveVariableType(name));
}

// ---------- diagram ----------

function initGraph() {
  state.graph = new StudyGraph({
    containerEl: document.getElementById("sv-graph"),
    initialGraph: state.study.graph,
    onTapBackground: (pos) => openNodeModal({ action: "add", x: pos.x, y: pos.y }),
    onTapNode: (node) => openNodeModal({ action: "edit", node }),
    onTopologyChanged: () => {
      if (state.noData) refreshVariableSelects();
      persist();
      updateGraphClasses();
    },
  });
  updateGraphClasses();

  document.getElementById("sv-mode-nodes").addEventListener("change", () => state.graph.setMode("nodes"));
  document.getElementById("sv-mode-edges").addEventListener("change", () => state.graph.setMode("edges"));
  document.getElementById("sv-zoom-in").addEventListener("click", () => state.graph.zoom(1));
  document.getElementById("sv-zoom-out").addEventListener("click", () => state.graph.zoom(-1));
  document.getElementById("sv-zoom-fit").addEventListener("click", () => state.graph.fit());
  document.getElementById("sv-legend-toggle").addEventListener("click", (e) => {
    const el = document.getElementById("sv-legend");
    el.hidden = !el.hidden;
    e.target.classList.toggle("active", !el.hidden);
    e.target.setAttribute("aria-pressed", String(!el.hidden));
  });
  document.getElementById("sv-graph-clear").addEventListener("click", () => {
    if (confirm("Clear the whole diagram? This can't be undone.")) state.graph.clear();
  });
}

/** Everything a Check result depends on structurally: the diagram's
 * variables and arrows, plus treatment, outcome and method. Node positions,
 * display labels and variable types are deliberately left out, so moving
 * or relabelling nodes keeps the last Check's highlighting. */
function checkSignature() {
  const q = state.study.question;
  const { nodes, edges } = state.graph.toDagShape();
  return JSON.stringify([
    [...nodes].sort(),
    edges.map(([a, b]) => `${a}->${b}`).sort(),
    q.treatment,
    q.outcome,
    q.method,
  ]);
}

function updateGraphClasses() {
  const q = state.study.question;
  // Backdoor/frontdoor/IV highlighting shows what the last Check found, so
  // it's dropped as soon as anything it depended on changes (and stays
  // dropped, even if the change is undone, until Check runs again).
  if (state.lastCheck && checkSignature() !== state.lastCheckSignature) {
    state.lastCheck = null;
    state.lastCheckSignature = null;
  }
  const structural = deriveStructuralRoles();
  const checked = state.lastCheck?.valid ? deriveCheckRoles(state.lastCheck) : {};
  state.graph.updateClasses({ treatment: q.treatment, outcome: q.outcome, ...structural, ...checked });
}

/** Mediator/collider highlighting is pure graph structure, so it's always
 * live - not gated behind a successful Check like backdoor/frontdoor/IV
 * are (those specifically represent "what Check found"). */
function deriveStructuralRoles() {
  const q = state.study.question;
  if (q.method !== "cd+po" || !q.treatment || !q.outcome || !state.graph) return {};
  const dag = state.graph.toDagShape();
  if (!dag.nodes.includes(q.treatment) || !dag.nodes.includes(q.outcome)) return {};
  return {
    mediatorVariables: findMediators(q.treatment, q.outcome, dag.nodes, dag.edges),
    colliderVariables: findColliders(dag.nodes, dag.edges, [q.treatment, q.outcome]),
  };
}

function deriveCheckRoles(checkResult) {
  const roles = { backdoorVariables: [], instrumentalVariables: [], frontdoorVariables: [] };
  for (const estimand of checkResult.estimands || []) {
    if (estimand.type === "backdoor") roles.backdoorVariables = estimand.variables;
    if (estimand.type === "iv") roles.instrumentalVariables = estimand.variables;
    if (estimand.type === "frontdoor") roles.frontdoorVariables = estimand.variables;
  }
  return roles;
}

// ---------- node modal ----------

let nodeModalState = null;

function defaultVariableLabel(src) {
  if (src === "") return ""; // diagram-only study: a named variable, typed in by the user
  if (isUnobservedVar(src)) return `Unobserved ${src}`;
  if (isReservedVarId(src)) return `User defined ${src}`;
  return src;
}

function populateNodeSrcOptions(excludeNodeId) {
  const used = state.graph.usedVariables(excludeNodeId);
  const select = document.getElementById("node-modal-src");
  const options = [];
  if (state.noData) {
    // A diagram-only study's variables are just names, so this select is
    // only Observed (value "": an ordinary variable, named by the Name
    // field) or Unobserved. Editing an unobserved node keeps its own id.
    options.push(`<option value="">Observed</option>`);
    const editingSrc = excludeNodeId ? state.graph.cy.getElementById(excludeNodeId).data("src") : null;
    const unobservedId = editingSrc && isUnobservedVar(editingSrc) ? editingSrc : state.graph.nextUnobservedId();
    options.push(`<option value="${unobservedId}">Unobserved</option>`);
    select.innerHTML = options.join("");
    return;
  }
  for (const name of state.columnNames) {
    if (used.has(name)) continue;
    options.push(`<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`);
  }
  const unobservedId = state.graph.nextUnobservedId();
  options.push(`<option value="${unobservedId}">Unobserved ${unobservedId}</option>`);
  const userDefinedId = state.graph.nextUserDefinedId();
  options.push(`<option value="${userDefinedId}">User defined ${userDefinedId}</option>`);
  select.innerHTML = options.join("");
}

function openNodeModal({ action, x, y, node }) {
  const nodeId = action === "edit" ? node.id() : state.graph.newNodeId();
  nodeModalState = { action, nodeId, x, y };

  document.getElementById("node-modal-title").textContent = action === "edit" ? "Edit node" : "Add node";
  document.getElementById("node-modal-delete").hidden = action !== "edit";

  populateNodeSrcOptions(action === "edit" ? nodeId : null);
  clearNodeModalError();
  const srcSelect = document.getElementById("node-modal-src");
  if (action === "edit") srcSelect.value = state.noData && !isUnobservedVar(node.data("src")) ? "" : node.data("src");

  const src = srcSelect.value;
  document.getElementById("node-modal-name").value = action === "edit" ? node.data("name") : defaultVariableLabel(src);
  document.getElementById("node-modal-type").innerHTML = typeSelectOptionsHtml(
    src,
    action === "edit" ? node.data("type") : effectiveVariableType(src)
  );

  new bootstrap.Modal(document.getElementById("node-modal")).show();
}

document.getElementById("node-modal-src").addEventListener("change", (e) => {
  const src = e.target.value;
  clearNodeModalError();
  const nameInput = document.getElementById("node-modal-name");
  const typeSelect = document.getElementById("node-modal-type");
  if (state.noData) {
    // Observed <-> Unobserved: keep whatever name and type the user already
    // chose - only swap in the default label if the name is empty or is
    // itself a default "Unobserved u<n>" label.
    if (!nameInput.value.trim() || /^Unobserved u\d+$/.test(nameInput.value.trim())) {
      nameInput.value = defaultVariableLabel(src);
    }
    typeSelect.innerHTML = typeSelectOptionsHtml(src, typeSelect.value);
    return;
  }
  nameInput.value = defaultVariableLabel(src);
  typeSelect.innerHTML = typeSelectOptionsHtml(src, effectiveVariableType(src));
});

function clearNodeModalError() {
  document.getElementById("node-modal-name").classList.remove("is-invalid");
  document.getElementById("node-modal-error").textContent = "";
}

function showNodeModalError(message) {
  document.getElementById("node-modal-name").classList.add("is-invalid");
  document.getElementById("node-modal-error").textContent = message;
}

/** Diagram-only study: an ordinary variable's name is its identity (src),
 * so it has to be non-empty, unique in the diagram, and not look like one
 * of the reserved unobserved/user-defined ids. Returns an error or null. */
function validateVariableName(name, editingNodeId) {
  if (!name) return "Enter a name for this variable.";
  if (isReservedVarId(name)) return `"${name}" is reserved for unobserved variables - choose a different name.`;
  if (state.graph.usedVariables(editingNodeId).has(name)) return `There's already a variable called "${name}" in the diagram.`;
  return null;
}

/** Diagram-only study: a variable's name changed (or it became unobserved) -
 * carry its treatment/outcome role and type override over to the new name,
 * or drop the role if it can no longer hold it. Must run before the graph
 * update, whose topology-change refresh would otherwise see the old name
 * missing and clear the role. */
function renameVariableReferences(oldSrc, newSrc) {
  const q = state.study.question;
  const canHoldRole = !isUnobservedVar(newSrc);
  if (q.treatment === oldSrc) q.treatment = canHoldRole ? newSrc : null;
  if (q.outcome === oldSrc) q.outcome = canHoldRole ? newSrc : null;
  if (oldSrc in q.variableTypes) {
    q.variableTypes[newSrc] = q.variableTypes[oldSrc];
    delete q.variableTypes[oldSrc];
  }
}

document.getElementById("node-modal-delete").addEventListener("click", () => {
  state.graph.deleteNode(nodeModalState.nodeId);
  bootstrap.Modal.getInstance(document.getElementById("node-modal")).hide();
});

document.getElementById("node-modal-save").addEventListener("click", () => {
  let src = document.getElementById("node-modal-src").value;
  let name = document.getElementById("node-modal-name").value.trim() || src;
  const type = document.getElementById("node-modal-type").value;

  if (state.noData && src === "") {
    const error = validateVariableName(name, nodeModalState.action === "edit" ? nodeModalState.nodeId : null);
    if (error) return showNodeModalError(error);
    src = name;
  }
  if (state.noData && nodeModalState.action === "edit") {
    const oldSrc = state.graph.cy.getElementById(nodeModalState.nodeId).data("src");
    if (oldSrc !== src) renameVariableReferences(oldSrc, src);
  }

  if (nodeModalState.action === "edit") {
    state.graph.updateNode(nodeModalState.nodeId, { src, name, type });
  } else {
    state.graph.addNode({ id: nodeModalState.nodeId, src, name, type, x: nodeModalState.x, y: nodeModalState.y });
  }
  setVariableType(src, type, { skipNodeSync: true }); // node already has this type from above
  bootstrap.Modal.getInstance(document.getElementById("node-modal")).hide();
});

// ---------- form controls ----------

function populateSelect(select, names, selected, { placeholder = false } = {}) {
  const placeholderHtml = placeholder ? `<option value=""></option>` : "";
  select.innerHTML = placeholderHtml + names.map((n) => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join("");
  select.value = selected && names.includes(selected) ? selected : "";
}

function updateSelectColors() {
  const q = state.study.question;
  document.getElementById("sv-treatment").style.backgroundColor = q.treatment ? TREATMENT_COLOR : "";
  document.getElementById("sv-outcome").style.backgroundColor = q.outcome ? OUTCOME_COLOR : "";
}

const METHOD_HELP = {
  "cd+po": "Draw a causal diagram; we identify a valid adjustment strategy (backdoor, frontdoor, or instrumental variable) from it.",
  "pd+fe": "For repeated observations of the same units over time. No diagram needed - declare the entity, time, and covariate columns below.",
};

/** Fills the Treatment/Outcome selects (and their type selects) from
 * variableNames(). For a diagram-only study this re-runs whenever the
 * diagram changes, since that's where the variables come from - a role
 * whose variable left the diagram (deleted, or made unobserved) is cleared. */
function refreshVariableSelects() {
  const q = state.study.question;
  const names = variableNames();
  if (q.treatment && !names.includes(q.treatment)) {
    q.treatment = null;
    q.treatmentSpec = null;
  }
  if (q.outcome && !names.includes(q.outcome)) q.outcome = null;

  populateSelect(document.getElementById("sv-treatment"), names, q.treatment, { placeholder: true });
  populateSelect(document.getElementById("sv-outcome"), names, q.outcome, { placeholder: true });

  if (q.treatment) syncTypeSelect(document.getElementById("sv-treatment-type"), q.treatment);
  else document.getElementById("sv-treatment-type").innerHTML = "";
  if (q.outcome) syncTypeSelect(document.getElementById("sv-outcome-type"), q.outcome);
  else document.getElementById("sv-outcome-type").innerHTML = "";
  updateSelectColors();
}

function render() {
  const q = state.study.question;
  document.getElementById("sv-method").value = q.method;
  document.getElementById("sv-method-help").textContent = METHOD_HELP[q.method];
  refreshVariableSelects();

  populateSelect(document.getElementById("sv-panel-entity"), state.columnNames, q.panelData.entity, { placeholder: true });
  populateSelect(document.getElementById("sv-panel-time"), state.columnNames, q.panelData.time, { placeholder: true });
  const covSelect = document.getElementById("sv-panel-covariates");
  covSelect.innerHTML = state.columnNames.map((n) => `<option value="${escapeHtml(n)}" ${q.panelData.covariates.includes(n) ? "selected" : ""}>${escapeHtml(n)}</option>`).join("");

  document.getElementById("sv-effect").value = q.effect;
  document.getElementById("sv-split-test-pc").value = q.splitTestPc;

  updateMethodVisibility();
  updateTreatmentGroupsVisibility();
  renderTreatmentGroupWidget();
}

function updateMethodVisibility() {
  const isPanel = state.study.question.method === "pd+fe";
  document.getElementById("sv-panel-fields").hidden = !isPanel;
  // Panel data has no causal diagram - identification comes from the fixed-
  // effects structure declared above, not a graph. The Check button (in the
  // row above this section) stays visible either way, since it's still how
  // a panel-data study gets validated and identified.
  document.getElementById("sv-diagram-section").hidden = isPanel;
  document.getElementById("sv-diagram-heading").textContent = isPanel ? "Study design" : "Causal diagram";
}

/** The treatment-groups toggle/widget just needs a treatment column picked
 * - the widget itself (numeric range editor vs per-value table) follows
 * the treatment's effective type, so there's no separate "how should the
 * treatment be used" choice to gate this on. */
function updateTreatmentGroupsVisibility() {
  const q = state.study.question;
  const toggleBtn = document.getElementById("sv-treatment-collapse-toggle");
  toggleBtn.hidden = !q.treatment || state.noData; // no data -> no groups to define
  if (toggleBtn.hidden) {
    bootstrap.Collapse.getOrCreateInstance(document.getElementById("sv-treatment-collapse"), { toggle: false }).hide();
  }
}

function expandTreatmentCollapse() {
  bootstrap.Collapse.getOrCreateInstance(document.getElementById("sv-treatment-collapse"), { toggle: false }).show();
}

document.getElementById("sv-method").addEventListener("change", (e) => {
  const q = state.study.question;
  q.method = e.target.value;
  document.getElementById("sv-method-help").textContent = METHOD_HELP[e.target.value];
  // Continuous treatment is PD+FE-only (DoWhy doesn't support it) - moving
  // away from PD+FE while it was selected would leave an invalid spec, so
  // drop it and let renderTreatmentGroupWidget() regenerate a fresh
  // grouped default, same as when a treatment's type changes.
  if (q.method !== "pd+fe" && q.treatmentSpec?.design === "continuous") {
    q.treatmentSpec = null;
  }
  updateMethodVisibility();
  renderTreatmentGroupWidget();
  updateGraphClasses();
  persist();
});

document.getElementById("sv-treatment").addEventListener("change", (e) => {
  const q = state.study.question;
  q.treatment = e.target.value || null;
  q.treatmentSpec = null; // stale for the new column
  if (q.treatment && !q.variableTypes[q.treatment]) {
    q.variableTypes[q.treatment] = effectiveVariableType(q.treatment);
  }
  if (q.treatment) syncTypeSelect(document.getElementById("sv-treatment-type"), q.treatment);
  else document.getElementById("sv-treatment-type").innerHTML = "";
  updateSelectColors();
  updateTreatmentGroupsVisibility();
  renderTreatmentGroupWidget();
  updateGraphClasses(); // was missing - node didn't recolor until an unrelated topology change
  persist();
  if (q.treatment && !document.getElementById("sv-treatment-collapse-toggle").hidden) expandTreatmentCollapse();
});

document.getElementById("sv-outcome").addEventListener("change", (e) => {
  const q = state.study.question;
  q.outcome = e.target.value || null;
  if (q.outcome && !q.variableTypes[q.outcome]) {
    q.variableTypes[q.outcome] = effectiveVariableType(q.outcome);
  }
  if (q.outcome) syncTypeSelect(document.getElementById("sv-outcome-type"), q.outcome);
  else document.getElementById("sv-outcome-type").innerHTML = "";
  updateSelectColors();
  updateGraphClasses(); // same fix as treatment, above
  persist();
});

document.getElementById("sv-treatment-type").addEventListener("change", (e) => {
  const q = state.study.question;
  if (q.treatment) setVariableType(q.treatment, e.target.value);
});
document.getElementById("sv-outcome-type").addEventListener("change", (e) => {
  const q = state.study.question;
  if (q.outcome) setVariableType(q.outcome, e.target.value);
});

document.getElementById("sv-panel-entity").addEventListener("change", (e) => {
  state.study.question.panelData.entity = e.target.value;
  persist();
});
document.getElementById("sv-panel-time").addEventListener("change", (e) => {
  state.study.question.panelData.time = e.target.value;
  persist();
});
document.getElementById("sv-panel-covariates").addEventListener("change", (e) => {
  state.study.question.panelData.covariates = [...e.target.selectedOptions].map((o) => o.value);
  persist();
});
document.getElementById("sv-panel-covariates-clear").addEventListener("click", () => {
  // A native <select multiple> only lets you deselect one option at a time
  // (ctrl/cmd-click), with no click-to-clear-all gesture - this button is
  // the explicit equivalent.
  const select = document.getElementById("sv-panel-covariates");
  [...select.options].forEach((o) => (o.selected = false));
  state.study.question.panelData.covariates = [];
  persist();
});

document.getElementById("sv-effect").addEventListener("change", (e) => {
  state.study.question.effect = e.target.value;
  persist();
});
document.getElementById("sv-split-test-pc").addEventListener("change", (e) => {
  const pc = Number(e.target.value);
  state.study.question.splitTestPc = Number.isFinite(pc) ? pc : 0;
  persist();
});

function renderTreatmentGroupWidget() {
  const q = state.study.question;
  const container = document.getElementById("sv-treatment-widget");
  if (state.noData || !q.treatment || document.getElementById("sv-treatment-collapse-toggle").hidden) {
    container.innerHTML = "";
    return;
  }
  const values = state.columns[q.treatment];
  // The widget's editor kind (numeric range vs per-value table) follows the
  // resolved type (dataset override / study override / sniff), not the raw
  // dataset type directly - so overriding a numeric column to categorical
  // (or back) here actually changes which editor shows up.
  const columnType = effectiveVariableType(q.treatment) === "numerical" ? "numeric" : "categorical";
  const widget = renderTreatmentWidget(container, {
    columnType,
    values,
    sampleValues: sampledColumn(q.treatment),
    topCategories: categoryCounts(values), // uncapped - the widget itself caps how many rows it shows
    initialSpec: q.treatmentSpec,
    // Continuous treatment is only meaningful for Panel Data with Fixed
    // Effects - DoWhy (CD+PO's whole estimation stack) doesn't support a
    // continuous treatment at all, so that choice isn't offered there. Also
    // not offered on the dataset page's balance tab (which always needs a
    // group split to compute anything), regardless of method.
    allowContinuous: q.method === "pd+fe",
    // Median split by default, and auto-filling Treated's lower bound from
    // Control's upper bound - see treatment-widget.js defaultNumericSplit().
    smartNumericDefaults: true,
    onChange: (spec) => {
      q.treatmentSpec = spec;
      persist();
    },
  });
  // Capture the widget's initial (possibly smart-defaulted) spec - onChange
  // only fires on user interaction, so without this a freshly-picked
  // treatment column would report "no group defined" until touched.
  q.treatmentSpec = widget.getSpec();
  persist();
}

// ---------- Check ----------

document.getElementById("sv-check-button").addEventListener("click", async () => {
  const status = document.getElementById("sv-check-status");
  status.textContent = "Checking…";

  const result = runCheck({
    question: state.study.question,
    graph: state.graph.toDagShape(),
    datasetColumns: state.columns,
    datasetSchema: state.schema,
    resolveType: effectiveVariableType,
    noData: state.noData,
  });
  state.lastCheck = result;
  state.lastCheckSignature = checkSignature();
  updateGraphClasses();

  status.textContent = "";
  showCheckModal(result);
});

function showCheckModal(result) {
  const body = document.getElementById("check-modal-body");
  if (state.noData) {
    body.innerHTML = diagramOnlyCheckHtml(result);
  } else if (!result.valid) {
    body.innerHTML = `
      <div class="alert alert-warning mb-0">
        <p class="mb-2"><b>Not ready yet:</b></p>
        <ul class="mb-0">${result.issues.map((key) => `<li>${issueHtml(key)}</li>`).join("")}</ul>
      </div>`;
  } else {
    const allModels = result.estimands.flatMap((e) => e.models);
    const estimandSummary = result.estimands
      .map((e) => `<li><b>${e.name}</b>${e.variables.length ? `: adjusting for ${e.variables.join(", ")}` : ""}</li>`)
      .join("");
    const colabUrl = `https://colab.research.google.com/github/${NOTEBOOKS_REPO}/blob/${NOTEBOOKS_BRANCH}/${IDENTIFICATION_NOTEBOOK_PATH}`;
    const repoUrl = `https://github.com/${NOTEBOOKS_REPO}/tree/${NOTEBOOKS_BRANCH}/notebooks`;
    const datasetUrl = `/data/view/?id=${state.dataset.id}`;

    body.innerHTML = `
      <div class="alert alert-success">Your diagram and data support estimating this effect.</div>
      <p class="text-muted small">This only confirms your diagram lets the effect be identified - it can't
        check whether the diagram itself matches the real-world system you're studying. That's the one
        assumption no software can verify for you.</p>
      <p>Identification found:</p>
      <ul>${estimandSummary}</ul>

      <hr class="my-3" />
      <h5>Next: run the analysis</h5>
      <p>
        This site doesn't run the actual estimation &mdash; that happens in a
        notebook, on your own computer or in Colab, using the same data you
        already have. Nothing about your data changes; you're just moving the
        last step somewhere with full Python statistics tooling.
      </p>
      <div class="mb-3">
        <label class="form-label" for="sv-model-select">Model</label>
        <div class="d-flex align-items-center gap-2">
          <select class="form-select w-auto" id="sv-model-select"></select>
          <a href="/articles/model-selection/" target="_blank">Help me choose</a>
          <a href="#" id="sv-model-article-link" target="_blank" hidden>What is this method?</a>
        </div>
      </div>
      <div class="d-flex align-items-center gap-2 mb-2">
        <span class="badge bg-secondary rounded-pill">1</span>
        <div>Download your study configuration: <button class="btn btn-sm btn-success" id="sv-download-config">Download config JSON</button></div>
      </div>
      <div class="d-flex align-items-center gap-2 mb-2">
        <span class="badge bg-secondary rounded-pill">2</span>
        <div>Have your data file handy &mdash; <a href="${datasetUrl}" target="_blank">${state.dataset.name}</a> (opens in a new tab).</div>
      </div>
      <div class="d-flex align-items-center gap-2 mb-2">
        <span class="badge bg-secondary rounded-pill">3</span>
        <div>
          Open the notebooks &mdash;
          <a href="${colabUrl}" target="_blank" class="btn btn-sm btn-outline-primary">Open in Colab &#8599;</a>
          or clone the <a href="${repoUrl}" target="_blank">notebooks repository</a> to run locally.
        </div>
      </div>
      <div class="d-flex align-items-center gap-2 mb-3">
        <span class="badge bg-secondary rounded-pill">4</span>
        <div>When the notebook asks for your config file and data file, provide the two files above.</div>
      </div>
      <p class="text-muted mb-0">
        The notebook re-checks everything independently (it doesn't just
        trust this page), so if anything here turns out to be a poor fit for
        your data, it'll tell you there too.
      </p>`;

    populateModelSelect(allModels);
    document.getElementById("sv-download-config").addEventListener("click", () => {
      const config = buildConfig({
        study: state.study,
        dataset: state.dataset,
        checkResult: state.lastCheck,
        selectedModelKey: state.study.question.modelKey,
      });
      downloadConfig(config, state.study);
    });
  }
  new bootstrap.Modal(document.getElementById("check-modal")).show();
}

// ---------- Check results: diagram-only study ----------

function variableLabel(src) {
  return state.graph.findNodeBySrc(src)?.data("name") || src;
}

function varList(srcs) {
  return srcs.map((s) => `<b>${escapeHtml(variableLabel(s))}</b>`).join(", ");
}

function articleLink(slug, text = "Learn more") {
  return ` <a href="/articles/${slug}/" target="_blank">${text}</a>`;
}

/** Bullet-point feedback on the diagram's structure relative to the chosen
 * treatment/outcome (see validate.js analyzeDiagram). */
function diagramFeedbackItems(d, treatment, outcome, issues = []) {
  const T = varList([treatment]);
  const O = varList([outcome]);
  const items = [];

  items.push(
    `${d.nodeCount} variable${d.nodeCount === 1 ? "" : "s"} (${d.observed.length} observed, ${d.unobserved.length} unobserved) and ${d.edgeCount} arrow${d.edgeCount === 1 ? "" : "s"}.`
  );
  if (!d.inGraph) return items;

  if (d.hasCycle) {
    items.push(`<span class="text-danger">The diagram contains a cycle.</span> Follow the arrows to find a loop and remove one of its arrows - a cause can't also be its own effect.${articleLink("dag")}`);
  }
  if (d.outcomeCausesTreatment && !issues.includes("outcome_causes_treatment")) { // else already in the issue list
    items.push(`<span class="text-danger">${O} causes ${T} in your diagram.</span> The outcome should come after the treatment - check the arrow directions.`);
  }
  if (d.directEdge) items.push(`${T} has a direct effect on ${O}.`);
  if (d.mediators.length) {
    items.push(
      `${T} also affects ${O} indirectly, through ${varList(d.mediators)} (mediators). The estimate is the <i>total</i> effect, including these paths, so mediators should not be adjusted for.${articleLink("mediation")}`
    );
  }
  if (d.confounders.length) {
    items.push(
      `Common causes of ${T} and ${O} (confounders): ${varList(d.confounders)}. Your data must include these so they can be adjusted for - otherwise the estimate is biased.${articleLink("confounding")}`
    );
  }
  if (d.unobservedConfounders.length) {
    items.push(
      `Unobserved common causes of ${T} and ${O}: ${varList(d.unobservedConfounders)}. These can't be adjusted for, so the effect can only be estimated if the diagram offers a way around them (a frontdoor path through observed mediators, or an instrumental variable). If you could measure one, make it an ordinary variable instead.${articleLink("identification")}`
    );
  }
  if (!d.confounders.length && !d.unobservedConfounders.length) {
    items.push(`No common causes of ${T} and ${O} are drawn. If you know of any, add them - leaving out a real confounder is the most common way an estimate goes wrong.`);
  }
  if (d.colliders.length) {
    items.push(
      `Colliders (variables caused by two or more others): ${varList(d.colliders)}. Don't adjust for these - conditioning on a collider can create a false association between its causes.${articleLink("collider")}`
    );
  }
  if (d.precisionVariables.length) {
    items.push(
      `Causes of ${O} unrelated to ${T}: ${varList(d.precisionVariables)}. Not required, but including them as covariates can make the estimate more precise.`
    );
  }
  if (d.postTreatmentNonMediators.length) {
    items.push(
      `Caused by ${T} but not affecting ${O}: ${varList(d.postTreatmentNonMediators)}. These play no part in the estimate and shouldn't be adjusted for.`
    );
  }
  if (d.isolated.length) {
    items.push(`Not connected to anything: ${varList(d.isolated)}. Connect them with arrows, or remove them.`);
  }
  if (d.disconnected.length) {
    items.push(`Not connected to ${T} or ${O}: ${varList(d.disconnected)}. These can't affect the estimate either way.`);
  }
  return items;
}

function modelListHtml(models) {
  return models
    .map((m) => {
      const slug = ESTIMATOR_ARTICLE_SLUGS[m.estimatorKey];
      const warnings = m.warnings.length ? `<br><span class="text-muted small">${m.warnings.map(escapeHtml).join(" ")}</span>` : "";
      return `<li>${escapeHtml(m.estimatorName)}${slug ? articleLink(slug, "what is this?") : ""}${warnings}</li>`;
    })
    .join("");
}

function estimandHtml(e) {
  const explain = {
    backdoor: e.variables.length
      ? `Adjust for ${varList(e.variables)} to block every non-causal (backdoor) path between treatment and outcome.`
      : "No adjustment needed - nothing in the diagram confounds treatment and outcome.",
    frontdoor: `Estimate the effect in two stages, through the mediators ${varList(e.variables)} - works even when the treatment and outcome share unobserved causes.`,
    iv: `Use ${varList(e.variables)} as an instrumental variable: something that affects the treatment, but affects the outcome only through it.`,
  }[e.type];
  const slug = { backdoor: "adjustment", frontdoor: "frontdoor-variable", iv: "iv" }[e.type];
  return `
    <li class="mb-2">
      <b>${escapeHtml(e.name)}</b>: ${explain}${slug ? articleLink(slug) : ""}
      <div class="small">Compatible models:</div>
      <ul class="small">${modelListHtml(e.models)}</ul>
    </li>`;
}

/** Columns a matching dataset would need - always treatment + outcome, plus
 * whichever adjustment set the user would use; every other observed
 * variable in the diagram is optional. */
function requiredColumnsHtml(result, treatment, outcome) {
  const options = result.estimands.map((e) => {
    const cols = [treatment, outcome, ...e.variables];
    return `<li>For <b>${escapeHtml(e.name)}</b>: ${varList(cols)}</li>`;
  });
  return `<ul class="small">${options.join("")}</ul>`;
}

function diagramOnlyCheckHtml(result) {
  const q = state.study.question;
  const d = result.diagram;
  const parts = [];

  if (result.valid) {
    parts.push(`
      <div class="alert alert-success">
        Your causal diagram allows this effect to be estimated &mdash; once you have data that matches it.
      </div>`);
  } else {
    let hint = "";
    if (result.issues.includes("treatment_or_outcome_missing")) {
      hint = variableNames().length < 2
        ? `<p class="mb-0 mt-2">Start by adding at least two variables to the diagram (click empty space in it), then choose them as Treatment and Outcome at the top of the page.</p>`
        : `<p class="mb-0 mt-2">Choose a Treatment and an Outcome at the top of the page from the variables in your diagram.</p>`;
    }
    parts.push(`
      <div class="alert alert-warning">
        <p class="mb-2"><b>Not ready yet:</b></p>
        <ul class="mb-0">${result.issues.map((key) => `<li>${issueHtml(key)}</li>`).join("")}</ul>
        ${hint}
      </div>`);
  }

  if (d) {
    parts.push(`
      <h5>About your diagram</h5>
      <ul>${diagramFeedbackItems(d, q.treatment, q.outcome, result.issues || []).map((i) => `<li>${i}</li>`).join("")}</ul>`);
  }

  if (result.valid) {
    const T = varList([q.treatment]);
    const O = varList([q.outcome]);
    const treatmentNumerical = effectiveVariableType(q.treatment) === "numerical";
    const outcomeNumerical = effectiveVariableType(q.outcome) === "numerical";

    parts.push(`
      <h5>What could be estimated</h5>
      <p>Identification found ${result.estimands.length === 1 ? "one way" : `${result.estimands.length} ways`} to estimate the effect of ${T} on ${O}:</p>
      <ul>${result.estimands.map(estimandHtml).join("")}</ul>
      <p>
        The result would be the <b>Average Treatment Effect</b> (ATE): the average change in ${O}
        ${outcomeNumerical ? "" : "(the probability of one of its two values)"} caused by moving from the
        Control to the Treated group. You can also choose the effect on just the treated (ATT) or just the
        control units (ATC).${articleLink("causal-effect")}
        ${
          treatmentNumerical
            ? `Since ${T} is numerical, you'd split its values into Control and Treated ranges (by default at the median).`
            : `Since ${T} is categorical, you'd assign each of its values to Control or Treated.`
        }${articleLink("control-and-treated", "more")}
      </p>

      <h5>What you'd need</h5>
      <p class="mb-1">A dataset with one row per unit (person, customer, store&hellip;) and a column for each variable you'd use. At minimum:</p>
      ${requiredColumnsHtml(result, q.treatment, q.outcome)}
      <ul class="small">
        ${outcomeNumerical ? "" : `<li>${O} is categorical, so it must have exactly two distinct values (e.g. yes/no).${articleLink("outcome")}</li>`}
        <li>Categorical variables used for adjustment should have no more than about 10 distinct values.${articleLink("cardinality")}</li>
        <li>Both the Control and Treated groups need a reasonable share of the rows (at least 5% each), across the range of the adjustment variables.${articleLink("positivity")}</li>
      </ul>

      <h5>What you'd learn</h5>
      <p>
        With matching data, you'd get an estimate of how much ${T} changes ${O}, with a confidence interval
        and p-value telling you how certain that estimate is${articleLink("confidence-interval", "(more)")}, plus refutation
        tests that check whether the estimate holds up under deliberate perturbation${articleLink("refutation", "(more)")}.
        Remember that the estimate is only as valid as the diagram: it's correct if your diagram matches the real world.
      </p>`);
  } else if (d?.inGraph) {
    parts.push(`
      <p>
        Fix the problems above and Check again. Without data, nothing else stands in the way &mdash; once the diagram
        allows the effect to be identified, this will tell you what you'd need to estimate it.
      </p>`);
  }

  parts.push(`
    <hr class="my-3" />
    <p class="text-muted mb-0">
      This study has no data, so no effect can actually be estimated here. When you have data,
      <a href="/data/">upload it</a> and create a new study from it, using this diagram as your guide.
    </p>`);

  return parts.join("");
}

function populateModelSelect(models) {
  const select = document.getElementById("sv-model-select");
  const articleLink = document.getElementById("sv-model-article-link");
  select.innerHTML = models.map((m) => `<option value="${m.methodKey}">${m.methodName}</option>`).join("");
  if (state.study.question.modelKey && models.some((m) => m.methodKey === state.study.question.modelKey)) {
    select.value = state.study.question.modelKey;
  }
  select.onchange = () => {
    state.study.question.modelKey = select.value;
    persist();
    const selected = models.find((m) => m.methodKey === select.value);
    const slug = selected && ESTIMATOR_ARTICLE_SLUGS[selected.estimatorKey];
    articleLink.hidden = !slug;
    if (slug) articleLink.href = `/articles/${slug}/`;
  };
  select.onchange();
}

main();
