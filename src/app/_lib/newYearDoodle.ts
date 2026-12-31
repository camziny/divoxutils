export function getNewYearDoodleYear(now: Date): number | null {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const day = now.getUTCDate();

  if (month === 11 && day === 31) return year + 1;
  if (month === 0 && day <= 2) return year;
  return null;
}
