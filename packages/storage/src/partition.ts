/** Shared date/hour partitioning for the data lake, local and S3 alike. */
export function partitionFor(ts: string): string {
  const date = new Date(ts)
  const day = date.toISOString().slice(0, 10)
  const hour = String(date.getUTCHours()).padStart(2, '0')
  return `date=${day}/hour=${hour}`
}
