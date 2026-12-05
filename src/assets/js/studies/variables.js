// Diagram-variable naming conventions. A node's `src` is either a dataset
// column name, a diagram-only variable typed in by the user (studies with
// no dataset), or one of two reserved id forms:
//   u<digits>  - unobserved variable (no data, can't be adjusted for)
//   x<digits>  - user-defined variable in a study that has a dataset, but
//                with no matching column
// Matched exactly (prefix + digits only), the same rule the notebooks use
// (causalwizard/plotting.py), so a column like "units" or "xp" is an
// ordinary observed variable, not mistaken for an unobserved one.

const UNOBSERVED_RE = /^u\d+$/;
const USER_DEFINED_RE = /^x\d+$/;

export function isUnobservedVar(name) {
  return UNOBSERVED_RE.test(name);
}

export function isUserDefinedVar(name) {
  return USER_DEFINED_RE.test(name);
}

/** Either reserved form - variables with no dataset column behind them. */
export function isReservedVarId(name) {
  return isUnobservedVar(name) || isUserDefinedVar(name);
}
