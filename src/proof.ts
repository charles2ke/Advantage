export interface ProofDetails {
  brandName: string
  title: string
  policyNumber: string
  rows: { label: string; value: string }[]
  note: string
}

const WIDTH = 1080
const MARGIN = 72

/** Breaks text at word boundaries, splitting only words that cannot fit. */
function wrap(
  context: CanvasRenderingContext2D,
  text: string,
  width: number,
  font: string,
): string[] {
  context.font = font
  const lines: string[] = []
  for (const paragraph of text.split(/\r?\n/)) {
    let line = ''
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const candidate = line ? `${line} ${word}` : word
      if (context.measureText(candidate).width <= width) {
        line = candidate
        continue
      }
      if (line) {
        lines.push(line)
        line = ''
      }
      let fragment = ''
      for (const character of word) {
        if (fragment && context.measureText(`${fragment}${character}`).width > width) {
          lines.push(fragment)
          fragment = character
        } else {
          fragment += character
        }
      }
      line = fragment
    }
    if (line) {
      lines.push(line)
    }
  }
  return lines.length ? lines : ['']
}

/** Draws a proof of insurance card as a picture that can be sent or shown on a phone. */
export async function proofImage(details: ProofDetails): Promise<Blob> {
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d')
  if (!context) {
    throw new Error('This browser cannot draw the card. Print the page instead.')
  }
  const font = (size: number, weight = 400) => `${weight} ${size}px system-ui, sans-serif`
  const width = WIDTH - MARGIN * 2
  const brandLines = wrap(context, `${details.brandName} · Proof of insurance`, width, font(34))
  const titleLines = wrap(context, details.title, width, font(60, 700))
  const policyLines = wrap(context, details.policyNumber, width, font(36))
  const rows = details.rows.map(({ label, value }) => ({
    labelLines: wrap(context, label, width, font(28)),
    valueLines: wrap(context, value, width, font(38, 600)),
  }))
  const noteLines = wrap(context, details.note, width, font(26))

  const headerTop = 64
  const brandLineHeight = 42
  const titleLineHeight = 70
  const policyLineHeight = 46
  const headerHeight =
    headerTop +
    brandLines.length * brandLineHeight +
    16 +
    titleLines.length * titleLineHeight +
    8 +
    policyLines.length * policyLineHeight +
    28
  const labelLineHeight = 34
  const valueLineHeight = 48
  const rowGap = 24
  const rowsHeight = rows.reduce(
    (height, row) =>
      height +
      row.labelLines.length * labelLineHeight +
      8 +
      row.valueLines.length * valueLineHeight +
      rowGap,
    0,
  )
  const noteLineHeight = 34
  const height = headerHeight + 40 + rowsHeight + 20 + noteLines.length * noteLineHeight + 36

  canvas.width = WIDTH
  canvas.height = height

  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, WIDTH, height)
  context.fillStyle = '#1f3a8a'
  context.fillRect(0, 0, WIDTH, headerHeight)
  context.fillStyle = '#ffffff'
  context.font = font(34)
  let y = headerTop
  for (const line of brandLines) {
    y += brandLineHeight
    context.fillText(line, MARGIN, y)
  }
  y += 16
  context.font = font(60, 700)
  for (const line of titleLines) {
    y += titleLineHeight
    context.fillText(line, MARGIN, y)
  }
  y += 8
  context.font = font(36)
  for (const line of policyLines) {
    y += policyLineHeight
    context.fillText(line, MARGIN, y)
  }

  y = headerHeight + 40
  rows.forEach(({ labelLines, valueLines }) => {
    context.fillStyle = '#4b5563'
    context.font = font(28)
    for (const line of labelLines) {
      y += labelLineHeight
      context.fillText(line, MARGIN, y)
    }
    y += 8
    context.fillStyle = '#111827'
    context.font = font(38, 600)
    for (const line of valueLines) {
      y += valueLineHeight
      context.fillText(line, MARGIN, y)
    }
    y += rowGap
  })

  y += 20
  context.fillStyle = '#4b5563'
  context.font = font(26)
  for (const line of noteLines) {
    y += noteLineHeight
    context.fillText(line, MARGIN, y)
  }

  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('The card could not be drawn.'))),
      'image/png',
    ),
  )
}
