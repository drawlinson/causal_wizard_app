import { StudyStore } from "./studies/db.js";
import { DatasetStore } from "./datasets/db.js";

function formatDate(ms) {
  return new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

let datasetsById = {};

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function rowHtml(record) {
  const datasetName = !record.datasetId
    ? `<span class="text-muted">No data (diagram only)</span>`
    : datasetsById[record.datasetId]?.name || "(dataset deleted)";
  return `
    <tr data-id="${record.id}">
      <td><a href="/studies/view/?id=${record.id}">${escapeHtml(record.name)}</a></td>
      <td>${datasetName}</td>
      <td>${formatDate(record.modifiedAt)}</td>
      <td>
        <a class="btn btn-sm btn-outline-primary" href="/studies/view/?id=${record.id}">Open</a>
        <button class="btn btn-sm btn-outline-secondary rename-button" data-id="${record.id}" data-name="${escapeHtml(record.name)}">Rename</button>
        <button class="btn btn-sm btn-outline-danger delete-button" data-id="${record.id}" data-name="${escapeHtml(record.name)}">Delete</button>
      </td>
    </tr>`;
}

async function renderList() {
  const records = await StudyStore.list();
  const table = document.getElementById("study-table");
  const tbody = document.getElementById("study-table-body");

  // No studies yet: lead with the two ways to start. The create form is
  // still offered alongside if there are datasets to pick from (or the user
  // arrived from a dataset's "Create study" button).
  const noStudies = records.length === 0;
  document.getElementById("studies-two-options").hidden = !noStudies;
  document.getElementById("studies-create-card").hidden = noStudies && Object.keys(datasetsById).length === 0;

  if (noStudies) {
    table.hidden = true;
    return;
  }
  table.hidden = false;
  tbody.innerHTML = records.map(rowHtml).join("");

  tbody.querySelectorAll(".delete-button").forEach((btn) => {
    btn.addEventListener("click", () => openDeleteModal(btn.dataset.id, btn.dataset.name));
  });

  tbody.querySelectorAll(".rename-button").forEach((btn) => {
    btn.addEventListener("click", () => openRenameModal(btn.dataset.id, btn.dataset.name));
  });
}

// ---------- rename modal ----------

let pendingRenameId = null;
const renameModalEl = document.getElementById("rename-modal");
const renameInput = document.getElementById("rename-modal-name");

function openRenameModal(id, name) {
  pendingRenameId = id;
  renameInput.value = name;
  renameInput.classList.remove("is-invalid");
  bootstrap.Modal.getOrCreateInstance(renameModalEl).show();
}

// Focus once the fade-in finishes - focusing earlier is ignored by Bootstrap.
renameModalEl.addEventListener("shown.bs.modal", () => {
  renameInput.focus();
  renameInput.select();
});

// A <form>, so Enter in the name field saves too.
document.getElementById("rename-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const newName = renameInput.value.trim();
  if (!newName) {
    renameInput.classList.add("is-invalid");
    return;
  }
  const record = await StudyStore.get(pendingRenameId);
  if (record && record.name !== newName) {
    record.name = newName;
    record.modifiedAt = Date.now();
    await StudyStore.put(record);
  }
  pendingRenameId = null;
  bootstrap.Modal.getInstance(renameModalEl).hide();
  renderList();
});

let pendingDeleteId = null;

function openDeleteModal(id, name) {
  pendingDeleteId = id;
  document.getElementById("delete-modal-name").textContent = name;
  new bootstrap.Modal(document.getElementById("delete-modal")).show();
}

document.getElementById("delete-modal-confirm").addEventListener("click", async () => {
  if (!pendingDeleteId) return;
  await StudyStore.delete(pendingDeleteId);
  pendingDeleteId = null;
  bootstrap.Modal.getInstance(document.getElementById("delete-modal")).hide();
  renderList();
});

/** datasetId null = a diagram-only study (see study-view.js state.noData). */
async function createStudy({ name, datasetId }) {
  const now = Date.now();
  const record = {
    id: StudyStore.newId(),
    name,
    datasetId,
    graph: { nodes: [], edges: [], variableTypes: {} },
    question: {
      method: "cd+po",
      treatment: null,
      outcome: null,
      treatmentSpec: null,
      // Per-study type overrides, keyed by column name - resolves the
      // dataset's sniffed/overridden type, the diagram node's type, and
      // the treatment/outcome type selectors into one consistent model.
      // See effectiveVariableType()/setVariableType() in study-view.js.
      variableTypes: {},
      effect: "ate",
      splitTestPc: 20,
      panelData: { entity: null, time: null, covariates: [] },
      modelKey: null,
    },
    createdAt: now,
    modifiedAt: now,
  };
  await StudyStore.put(record);
  window.location.href = `/studies/view/?id=${record.id}`;
}

document.getElementById("create-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const datasetId = document.getElementById("study-dataset").value || null;
  const name = document.getElementById("study-name").value.trim() || (datasetId ? "Untitled study" : "Untitled causal diagram");
  await createStudy({ name, datasetId });
});

document.getElementById("studies-create-diagram").addEventListener("click", () =>
  createStudy({ name: "Untitled causal diagram", datasetId: null })
);

async function init() {
  const datasets = await DatasetStore.list();
  datasetsById = Object.fromEntries(datasets.map((d) => [d.id, d]));

  // "No data" is always offered, and is the default - see study-view.js
  // for what a diagram-only study can do.
  const select = document.getElementById("study-dataset");
  select.innerHTML =
    `<option value="">No data - draw causal diagram</option>` +
    datasets.map((d) => `<option value="${d.id}">${escapeHtml(d.name)}</option>`).join("");

  // Coming from a dataset's own page (its "Create study" button) -
  // preselect that dataset, and jump straight to naming the study since
  // the dataset's already chosen.
  const requestedDatasetId = new URLSearchParams(window.location.search).get("datasetId");
  const fromDataset = requestedDatasetId && datasetsById[requestedDatasetId];
  if (fromDataset) select.value = requestedDatasetId;

  await renderList();
  if (fromDataset) document.getElementById("study-name").focus();
}

init();
