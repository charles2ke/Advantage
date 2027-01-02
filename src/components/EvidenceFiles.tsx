import { useEffect, useState } from 'react'
import { downloadBlob } from '../download'
import { formatFileSize } from '../domain/format'
import type { ClaimAttachment } from '../domain/types'
import { useEvidence } from '../state/EvidenceContext'

/** The photos and documents of a claim, which can be opened when the files were kept. */
export function EvidenceFiles({
  claimId,
  attachments,
}: {
  claimId: string
  attachments: ClaimAttachment[]
}) {
  const { read } = useEvidence()
  const [problem, setProblem] = useState<string | null>(null)
  const [preview, setPreview] = useState<{ url: string; name: string } | null>(null)

  useEffect(() => {
    const url = preview?.url
    return () => {
      if (url) {
        URL.revokeObjectURL(url)
      }
    }
  }, [preview])

  async function open(attachment: ClaimAttachment, show: (file: Blob) => void) {
    setProblem(null)
    try {
      const file = await read(claimId, attachment)
      if (file) {
        show(file)
      } else {
        setProblem(`${attachment.name} is not kept in this browser. Only its details are.`)
      }
    } catch (error) {
      setProblem(error instanceof Error ? error.message : `${attachment.name} could not be opened.`)
    }
  }

  return (
    <div>
      <strong>Photos and documents</strong>
      <ul className="attachment-list">
        {attachments.map((attachment, index) => (
          <li key={attachment.id ?? `${attachment.name}-${index}`}>
            <span>
              {attachment.name}{' '}
              <span className="field__help">
                {formatFileSize(attachment.size)}
                {!attachment.id && ', details only'}
              </span>
            </span>
            {attachment.id && (
              <span className="button-row">
                {attachment.type.startsWith('image/') && (
                  <button
                    type="button"
                    className="button button--ghost button--small"
                    aria-label={`View ${attachment.name}`}
                    onClick={() =>
                      void open(attachment, (file) =>
                        setPreview({ url: URL.createObjectURL(file), name: attachment.name }),
                      )
                    }
                  >
                    View
                  </button>
                )}
                <button
                  type="button"
                  className="button button--ghost button--small"
                  aria-label={`Download ${attachment.name}`}
                  onClick={() =>
                    void open(attachment, (file) => downloadBlob(file, attachment.name))
                  }
                >
                  Download
                </button>
              </span>
            )}
          </li>
        ))}
      </ul>
      {problem && (
        <p className="alert alert--error" role="alert">
          {problem}
        </p>
      )}
      {preview && (
        <figure className="evidence-preview">
          <img
            src={preview.url}
            alt={`Preview of ${preview.name}`}
            onError={() => {
              setPreview(null)
              setProblem(`This browser cannot show ${preview.name}. Download it instead.`)
            }}
          />
          <figcaption>
            <button
              type="button"
              className="button button--ghost button--small"
              onClick={() => setPreview(null)}
            >
              Close preview
            </button>
          </figcaption>
        </figure>
      )}
    </div>
  )
}
