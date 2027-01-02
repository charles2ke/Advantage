/** Saves a file from memory to the customer's device. */
export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  document.body.append(link)
  link.click()
  link.remove()
  // Some browsers read the file after the click has returned, so the URL is kept for a while.
  window.setTimeout(() => URL.revokeObjectURL(url), 40_000)
}
