import { afterEach, describe, expect, it, vi } from 'vitest'
import { proofImage } from '../src/proof'

afterEach(() => vi.restoreAllMocks())

describe('proof image', () => {
  it('wraps long content and gives the canvas enough height for every line', async () => {
    let canvasHeight = 0
    const lines: string[] = []
    const context = {
      font: '10px sans-serif',
      fillStyle: '',
      measureText: (text: string) => {
        const size = Number(context.font.match(/\d+(?=px)/)?.[0] ?? 10)
        return { width: text.length * size * 0.6 }
      },
      fillRect: vi.fn(),
      fillText: vi.fn((text: string) => lines.push(text)),
    } as unknown as CanvasRenderingContext2D
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context)
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (callback) {
      canvasHeight = this.height
      callback(new Blob(['image']))
    })

    const title = 'Long policy title '.repeat(9).trim()
    const holder = 'Policy holder name '.repeat(12).trim()
    const identifier = 'A'.repeat(80)
    const note = 'This card reflects the policy terms. '.repeat(15).trim()

    await expect(
      proofImage({
        brandName: 'Advantage',
        title,
        policyNumber: identifier,
        rows: [
          { label: 'Policyholder', value: holder },
          { label: 'Reference', value: identifier },
        ],
        note,
      }),
    ).resolves.toBeInstanceOf(Blob)

    expect(lines.join(' ')).toContain(title)
    expect(lines.join(' ')).toContain(holder)
    expect(lines.join(' ')).toContain(note)
    expect(lines.join('')).toContain(identifier)
    expect(canvasHeight).toBeGreaterThan(420 + 2 * 110)
    for (const line of lines) {
      const size = Number(context.font.match(/\d+(?=px)/)?.[0] ?? 10)
      expect(line.length * size * 0.6).toBeLessThanOrEqual(936)
    }
  })
})
