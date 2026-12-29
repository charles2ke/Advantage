export interface ProofDetails {
  brandName: string
  title: string
  policyNumber: string
  rows: { label: string; value: string }[]
  note: string
}

const WIDTH = 1080
const MARGIN = 72

/** Shortens text that would run off the card. */
function fit(context: CanvasRenderingContext2D, text: string, width: number): string {
  if (context.measureText(text).width <= width) {
    return text
  }
  let shortened = text
  while (shortened && context.measureText(`${shortened}…`).width > width) {
    shortened = shortened.slice(0, -1)
  }
  return `${shortened}…`
}

/** Draws a proof of insurance card as a picture that can be sent or shown on a phone. */
export async function proofImage(details: ProofDetails): Promise<Blob> {
  const canvas = document.createElement('canvas')
  const height = 420 + details.rows.length * 110
  canvas.width = WIDTH
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) {
    throw new Error('This browser cannot draw the card. Print the page instead.')
  }
  const font = (size: number, weight = 400) => `${weight} ${size}px system-ui, sans-serif`
  const width = WIDTH - MARGIN * 2

  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, WIDTH, height)
  context.fillStyle = '#1f3a8a'
  context.fillRect(0, 0, WIDTH, 260)
  context.fillStyle = '#ffffff'
  context.font = font(34)
  context.fillText(fit(context, `${details.brandName} · Proof of insurance`, width), MARGIN, 90)
  context.font = font(60, 700)
  context.fillText(fit(context, details.title, width), MARGIN, 165)
  context.font = font(36)
  context.fillText(details.policyNumber, MARGIN, 220)

  details.rows.forEach(({ label, value }, index) => {
    const top = 330 + index * 110
    context.fillStyle = '#4b5563'
    context.font = font(28)
    context.fillText(label, MARGIN, top)
    context.fillStyle = '#111827'
    context.font = font(38, 600)
    context.fillText(fit(context, value, width), MARGIN, top + 46)
  })

  context.fillStyle = '#4b5563'
  context.font = font(26)
  context.fillText(fit(context, details.note, width), MARGIN, height - 40)

  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('The card could not be drawn.'))),
      'image/png',
    ),
  )
}
