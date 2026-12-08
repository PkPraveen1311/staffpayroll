/** Round payroll amounts to whole rupees consistently with spreadsheet ROUND. */
export function roundPayrollAmount(value: number): number {
  const magnitude = Math.abs(value);
  const roundingTolerance = Number.EPSILON * Math.max(1, magnitude);
  const roundedMagnitude = Math.floor(magnitude + 0.5 + roundingTolerance);
  return Math.sign(value) * roundedMagnitude;
}