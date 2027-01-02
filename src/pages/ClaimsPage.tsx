import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import { ErrorSummary } from '../components/ErrorSummary'
import { EvidenceFiles } from '../components/EvidenceFiles'
import { StatusBadge } from '../components/StatusBadge'
import { getProduct } from '../domain/catalog'
import { CLAIM_ATTACHMENT_ACCEPT, readClaimFile, type ClaimDetails } from '../domain/claimEvidence'
import {
  claimFilterLabels,
  claimStatusLabels,
  claimTransitions,
  matchesClaimFilter,
  remainingSumInsured,
  settlementAmount,
  validateAttachments,
  validateClaimInput,
  type ClaimFilter,
  type ClaimInput,
} from '../domain/claims'
import {
  formatCurrency,
  formatDate,
  formatFileSize,
  formatWholeCurrency,
} from '../domain/format'
import { getMarket } from '../domain/markets'
import { periodOn, termsOn } from '../domain/periods'
import type { Claim, ClaimAttachment, ClaimStatus, Policy } from '../domain/types'
import { createTextRecogniser } from '../integrations/ocr'
import { navigate } from '../router'
import { newId, useApp } from '../state/AppContext'
import { useClaimDraft } from '../state/claimDraft'
import { usePendingEvidence } from '../state/pendingEvidence'
import { useRemote } from '../state/RemoteContext'
import { policyByNumber } from '../state/selectors'

const transitionNotes: Record<ClaimStatus, string> = {
  submitted: 'Claim received.',
  in_review: 'A claims handler is reviewing the evidence.',
  approved: 'The claim has been approved and is awaiting payment.',
  declined: 'The claim falls outside the terms of the policy.',
  settled: 'Settlement has been paid to the policyholder.',
}

const claimFilters = Object.keys(claimFilterLabels) as ClaimFilter[]

const detailLabels: Record<keyof ClaimDetails, string> = {
  policyNumber: 'policy',
  incidentDate: 'date of the incident',
  description: 'what happened',
  amountClaimed: 'amount claimed',
}

/** What reading the chosen files filled in, shown so the customer knows to check it. */
interface AutofillResult {
  fileNames: string[]
  filled: string[]
  errors: string[]
}

function listOf(items: string[]): string {
  return items.length <= 1
    ? items.join('')
    : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}

/** What can be claimed on the terms that applied on the day of the incident. */
function coverHint(policy: Policy, claims: Claim[], incidentDate: string): string {
  const incident = incidentDate ? new Date(incidentDate) : new Date()
  const period = periodOn(policy, incident)
  if (!period) {
    return incidentDate
      ? 'The policy did not cover this date.'
      : 'Enter the date of the incident to see how much you can claim.'
  }
  return `You can claim up to ${formatCurrency(
    remainingSumInsured(policy, claims, incident),
  )} in this period of cover. An excess of ${formatWholeCurrency(
    termsOn(period, incident).excess,
  )} applies to each claim. This is for the period from ${formatDate(period.startDate)} to ${formatDate(
    period.endDate,
  )}.`
}

export function ClaimsPage() {
  const { state, dispatch, dispatchAndWait } = useApp()
  const {
    pending: pendingEvidence,
    discarded: discardedEvidence,
    acknowledged: acknowledgedClaims,
    isDataReplacementInProgress,
    save: saveEvidence,
    discard: discardEvidence,
  } = usePendingEvidence()
  const { draft: startedDraft, setDraft } = useClaimDraft()
  const unconfirmed = pendingEvidence.find((item) => !item.acknowledged)
  const retainedDraft = unconfirmed?.draft
  const claimablePolicies = state.policies.filter((policy) => policy.status !== 'cancelled')

  /** Answers already given to the assistant. */
  const [started] = useState(startedDraft)
  useEffect(() => () => setDraft(null), [setDraft])
  const [policyNumber, setPolicyNumber] = useState(retainedDraft?.policyNumber ?? started?.policyNumber ?? '')
  const [incidentDate, setIncidentDate] = useState(retainedDraft?.incidentDate ?? started?.incidentDate ?? '')
  const [description, setDescription] = useState(retainedDraft?.description ?? started?.description ?? '')
  const [amountClaimed, setAmountClaimed] = useState(retainedDraft?.amountClaimed ?? started?.amountClaimed ?? '')
  const [attachments, setAttachments] = useState<ClaimAttachment[]>(
    () => unconfirmed?.files.map(({ attachment }) => attachment) ?? [],
  )
  /** The chosen files by attachment id, kept in memory until the claim is submitted. */
  const files = useRef(new Map<string, File>(
    unconfirmed?.files.flatMap(({ attachment, file }) =>
      attachment.id && file ? [[attachment.id, file] as [string, File]] : [],
    ),
  ))
  const restoredClaimId = useRef(unconfirmed?.claimId)
  const [reading, setReading] = useState<string[]>([])
  const [autofill, setAutofill] = useState<AutofillResult | null>(null)
  const [errors, setErrors] = useState<string[]>([])
  useEffect(() => {
    if (!restoredClaimId.current || !acknowledgedClaims.includes(restoredClaimId.current)) return
    files.current.clear()
    setIncidentDate('')
    setDescription('')
    setAmountClaimed('')
    setAttachments([])
    setAutofill(null)
    restoredClaimId.current = undefined
  }, [acknowledgedClaims])
  // Reading files is asynchronous, so the latest form values are kept here for when it finishes.
  const form = useRef({ policyNumber, incidentDate, description, amountClaimed })
  useEffect(() => {
    form.current = { policyNumber, incidentDate, description, amountClaimed }
  })
  /** Bumped whenever a pending read should no longer fill anything in. */
  const fileRead = useRef(0)
  const [submittedClaimId, setSubmittedClaimId] = useState<string | null>(unconfirmed?.claimId ?? null)
  const [filter, setFilter] = useState<ClaimFilter>('all')
  const selectedPolicy = claimablePolicies.find((policy) => policy.policyNumber === policyNumber)
  const visibleClaims = state.claims.filter((claim) => matchesClaimFilter(claim, filter))
  const submittedReference = useMemo(
    () => state.claims.find((claim) => claim.id === submittedClaimId)?.reference ?? null,
    [state.claims, submittedClaimId],
  )

  async function chooseFiles(event: ChangeEvent<HTMLInputElement>) {
    const input = event.target
    const chosen = Array.from(input.files ?? [])
    // Clearing the input lets the same file be chosen again after removing it.
    input.value = ''
    if (chosen.length === 0) {
      return
    }
    const added = chosen.map(({ name, type, size }) => ({ id: newId(), name, type, size }))
    const fileErrors = validateAttachments([...attachments, ...added])
    if (fileErrors.length > 0) {
      setAutofill({ fileNames: [], filled: [], errors: fileErrors })
      return
    }
    setAttachments((current) => [...current, ...added])
    added.forEach(({ id }, index) => files.current.set(id, chosen[index]))
    setAutofill(null)
    const names = chosen.map((file) => file.name)
    setReading((current) => [...current, ...names])
    const read = fileRead.current

    const policyNumbers = claimablePolicies.map((policy) => policy.policyNumber)
    const found: ClaimDetails = {}
    const sources: Partial<Record<keyof ClaimDetails, string>> = {}
    const recogniser = createTextRecogniser()
    for (const file of chosen) {
      // The customer may have submitted the claim or removed a file in the meantime.
      if (read !== fileRead.current) {
        break
      }
      const details = await readClaimFile(file, policyNumbers, recogniser.recognise, getMarket(state.settings.market).locale)
      for (const [key, value] of Object.entries(details) as [keyof ClaimDetails, never][]) {
        if (found[key] === undefined) {
          found[key] = value
          sources[key] = file.name
        }
      }
    }

    recogniser.close()

    if (read !== fileRead.current) {
      return
    }
    setReading((current) => current.filter((name) => !names.includes(name)))
    // Only empty fields are filled in, so nothing the customer typed is replaced.
    const { policyNumber, incidentDate, description, amountClaimed } = form.current
    const filled: (keyof ClaimDetails)[] = []
    if (found.policyNumber && !policyNumber) {
      setPolicyNumber(found.policyNumber)
      form.current.policyNumber = found.policyNumber
      filled.push('policyNumber')
    }
    if (found.incidentDate && !incidentDate) {
      setIncidentDate(found.incidentDate)
      form.current.incidentDate = found.incidentDate
      filled.push('incidentDate')
    }
    if (found.description && !description.trim()) {
      setDescription(found.description)
      form.current.description = found.description
      filled.push('description')
    }
    if (found.amountClaimed !== undefined && !amountClaimed) {
      setAmountClaimed(String(found.amountClaimed))
      form.current.amountClaimed = String(found.amountClaimed)
      filled.push('amountClaimed')
    }
    setAutofill({
      // Name only the files something was filled in from, or every file when nothing was.
      fileNames:
        filled.length > 0
          ? [...new Set(filled.map((key) => sources[key] as string))]
          : chosen.map((file) => file.name),
      filled: filled.map((key) => detailLabels[key]),
      errors: [],
    })
  }

  function stopReading() {
    fileRead.current += 1
    setReading([])
  }

  function removeAttachment(index: number) {
    stopReading()
    const removed = attachments[index]
    if (removed?.id) {
      files.current.delete(removed.id)
    }
    setAttachments((current) => current.filter((_, position) => position !== index))
    setAutofill(null)
  }

  function submitClaim() {
    if (isDataReplacementInProgress()) {
      setErrors(['Wait for the data replacement to finish before submitting a claim.'])
      return
    }
    const input: ClaimInput = {
      policyNumber,
      incidentDate,
      description,
      amountClaimed: Number(amountClaimed),
      attachments,
    }
    const policy = policyByNumber(state, policyNumber)
    const now = new Date()
    const found = validateClaimInput(input, policy, now, state.claims)
    setErrors(found)
    setSubmittedClaimId(null)
    if (found.length > 0 || !policy) {
      return
    }
    stopReading()
    const id = newId()
    const claim = dispatchAndWait({ type: 'claim/created', id, input, now: now.toISOString() })
    setSubmittedClaimId(id)
    restoredClaimId.current = id
    saveEvidence(
      id,
      attachments.map((attachment) => ({
        attachment,
        file: attachment.id ? files.current.get(attachment.id) : undefined,
      })),
      claim,
      { policyNumber, incidentDate, description, amountClaimed },
    )
    void claim.then(() => {
      attachments.forEach(({ id }) => { if (id) files.current.delete(id) })
      setIncidentDate('')
      setDescription('')
      setAmountClaimed('')
      setAttachments([])
      setAutofill(null)
    }, () => undefined)
  }

  return (
    <div className="page">
      <header className="page__header">
        <h1>Claims</h1>
        <p>
          Tell us what happened and we will get your claim moving. You can follow every step here.
        </p>
      </header>

      <section className="section">
        <h2>Make a claim</h2>
        {pendingEvidence.filter((item) => !item.saving).map(({ claimId, files: failed, failure }) => (
          <div className="alert alert--error" role="alert" key={claimId}>
            {failure === 'claim' ? (
              <>The claim could not be confirmed. Check your claims before submitting again, and keep your original files.</>
            ) : (
              <>
                {listOf(failed.map(({ attachment }) => attachment.name))} could not be kept, so only{' '}
                {failed.length === 1 ? 'its details are' : 'their details are'} on the claim. Hold on
                to the original.
                <button
                  type="button"
                  className="button button--secondary button--small"
                  onClick={() => saveEvidence(claimId, failed)}
                >
                  Retry saving files
                </button>
              </>
            )}
            <button
              type="button"
              className="button button--secondary button--small"
              onClick={() => {
                if (failure === 'claim' && unconfirmed?.claimId === claimId) {
                  const discarded = new Set(failed.map(({ attachment }) => attachment))
                  const ids = new Set(failed.flatMap(({ attachment }) => attachment.id ? [attachment.id] : []))
                  ids.forEach((id) => files.current.delete(id))
                  setAttachments((current) =>
                    current.filter((attachment) => !discarded.has(attachment) && (!attachment.id || !ids.has(attachment.id))),
                  )
                  setAutofill(null)
                }
                discardEvidence(claimId)
              }}
            >
              {failed.length ? 'Discard unsaved files' : 'Dismiss'}
            </button>
          </div>
        ))}
        {claimablePolicies.length === 0 ? (
          <div className="card empty-state">
            <p>You need an active policy before you can make a claim.</p>
            <button type="button" className="button" onClick={() => navigate('/quote')}>
              Get a quote
            </button>
          </div>
        ) : (
          <div className="card">
            <ErrorSummary title="We could not submit your claim" errors={errors} />
            {unconfirmed?.saving && (
              <div className="alert alert--info" role="status">
                Submitting your claim. Keep this tab open.
              </div>
            )}
            {submittedReference &&
              pendingEvidence.some((item) => item.claimId === submittedClaimId && item.saving && item.acknowledged) && (
              <div className="alert alert--info" role="status">
                Saving the photos and documents of claim {submittedReference}. Keep this tab open.
              </div>
            )}
            {submittedReference &&
              !pendingEvidence.some((item) => item.claimId === submittedClaimId) &&
              !discardedEvidence.includes(submittedClaimId!) && (
              <div className="alert alert--success" role="status">
                <strong>Claim {submittedReference} submitted.</strong>
                <p>We will be in touch within one working day.</p>
              </div>
            )}
            {submittedReference && submittedClaimId && discardedEvidence.includes(submittedClaimId) && (
              <div className="alert alert--info" role="status">
                The pending submission was dismissed. Check your claims and keep the original files.
              </div>
            )}

            {started && !submittedReference && (
              <div className="alert alert--info" role="status">
                The assistant filled in your answers. Check them, then submit the claim.
              </div>
            )}

            <fieldset disabled={Boolean(unconfirmed)} style={{ border: 0, padding: 0, margin: 0 }}>
            <div className="field">
              <label htmlFor="claimFiles">Photos and documents (optional)</label>
              <input
                id="claimFiles"
                className="file-input"
                type="file"
                multiple
                accept={CLAIM_ATTACHMENT_ACCEPT}
                aria-describedby="claimFiles-help"
                onChange={(event) => {
                  void chooseFiles(event)
                }}
              />
              <span id="claimFiles-help" className="field__help">
                Add photos of the damage, receipts, invoices or reports, up to 10 MB each. We read
                documents and the writing in photos and scans, on this device, to fill in the empty
                fields below.
              </span>
            </div>
            {reading.length > 0 && (
              <div className="alert alert--info" role="status">
                Reading {listOf(reading)}… You can carry on filling in the form.
              </div>
            )}
            {autofill && autofill.errors.length > 0 && (
              <div className="alert alert--error" role="alert">
                <strong>We could not add these files</strong>
                <ul>
                  {autofill.errors.map((error) => (
                    <li key={error}>{error}</li>
                  ))}
                </ul>
              </div>
            )}
            {autofill && autofill.errors.length === 0 && (
              <div className="alert alert--info" role="status">
                {autofill.filled.length > 0 ? (
                  <p>
                    We filled in the {listOf(autofill.filled)} from {listOf(autofill.fileNames)}.
                    Check the details before you submit the claim.
                  </p>
                ) : (
                  <p>
                    We could not find any claim details to fill in from{' '}
                    {listOf(autofill.fileNames)}, but {autofill.fileNames.length === 1 ? 'it is' : 'they are'}{' '}
                    attached to the claim.
                  </p>
                )}
              </div>
            )}
            {attachments.length > 0 && (
              <ul className="attachment-list" aria-label="Attached files">
                {attachments.map((attachment, index) => (
                  <li key={attachment.id ?? `${attachment.name}-${index}`}>
                    <span>
                      {attachment.name}{' '}
                      <span className="field__help">{formatFileSize(attachment.size)}</span>
                    </span>
                    <button
                      type="button"
                      className="button button--secondary button--small"
                      aria-label={`Remove ${attachment.name}`}
                      onClick={() => removeAttachment(index)}
                    >
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div className="field">
              <label htmlFor="policyNumber">Policy</label>
              <select
                id="policyNumber"
                value={policyNumber}
                aria-describedby={selectedPolicy ? 'policyNumber-help' : undefined}
                onChange={(event) => setPolicyNumber(event.target.value)}
              >
                <option value="">Please choose…</option>
                {claimablePolicies.map((policy) => (
                  <option key={policy.id} value={policy.policyNumber}>
                    {getProduct(policy.productId).name} — {policy.policyNumber}
                  </option>
                ))}
              </select>
              {selectedPolicy && (
                <span id="policyNumber-help" className="field__help">
                  {coverHint(selectedPolicy, state.claims, incidentDate)}
                </span>
              )}
            </div>
            <div className="field">
              <label htmlFor="incidentDate">Date of the incident</label>
              <input
                id="incidentDate"
                type="date"
                value={incidentDate}
                onChange={(event) => setIncidentDate(event.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="description">What happened?</label>
              <textarea
                id="description"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
              <span className="field__help">
                Include where it happened and any third parties involved.
              </span>
            </div>
            <div className="field">
              <label htmlFor="amountClaimed">Amount claimed</label>
              <input
                id="amountClaimed"
                type="number"
                min={0}
                step={10}
                value={amountClaimed}
                onChange={(event) => setAmountClaimed(event.target.value)}
              />
            </div>
            <div className="button-row">
              <button type="button" className="button" onClick={submitClaim}>
                Submit claim
              </button>
            </div>
            </fieldset>
          </div>
        )}
      </section>

      <section className="section">
        <div className="section__title">
          <h2>Your claims</h2>
          {state.claims.length > 1 && (
            <div className="field field--inline">
              <label htmlFor="claimFilter">Filter by status</label>
              <select
                id="claimFilter"
                value={filter}
                onChange={(event) => setFilter(event.target.value as ClaimFilter)}
              >
                {claimFilters.map((option) => (
                  <option key={option} value={option}>
                    {`${claimFilterLabels[option]} (${
                      state.claims.filter((claim) => matchesClaimFilter(claim, option)).length
                    })`}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
        {state.claims.length === 0 ? (
          <div className="card empty-state">
            <p>You have not made any claims.</p>
          </div>
        ) : visibleClaims.length === 0 ? (
          <div className="card empty-state">
            <p>No claims match this filter.</p>
            <button
              type="button"
              className="button button--secondary"
              onClick={() => setFilter('all')}
            >
              Show all claims
            </button>
          </div>
        ) : (
          <div className="grid">
            {visibleClaims.map((claim) => (
              <ClaimCard
                key={claim.id}
                claim={claim}
                onAdvance={(status, note) =>
                  dispatch({
                    type: 'claim/advanced',
                    claimId: claim.id,
                    status,
                    note: note || transitionNotes[status],
                    now: new Date().toISOString(),
                  })
                }
              />
            ))}
          </div>
        )}
      </section>
    </div>
  )
}

function ClaimCard({
  claim,
  onAdvance,
}: {
  claim: Claim
  /** Moves the claim on; a blank note means the standard note for the new status. */
  onAdvance: (status: ClaimStatus, note: string) => void
}) {
  const { state } = useApp()
  const { session } = useRemote()
  const [note, setNote] = useState('')
  const policy = policyByNumber(state, claim.policyNumber)
  const product = getProduct(claim.productId)
  const nextStatuses = claimTransitions[claim.status]
  const settled =
    claim.settledAmount ??
    (claim.status === 'settled' && policy ? settlementAmount(claim, policy) : undefined)
  const noteId = `claim-note-${claim.id}`

  return (
    <article className="card record">
      <div className="record__head">
        <div>
          <h3>
            {product.name} claim <span className="record__reference">{claim.reference}</span>
          </h3>
          <span className="record__reference">Policy {claim.policyNumber}</span>
        </div>
        <StatusBadge status={claim.status} />
      </div>

      <div className="record__meta">
        <div>
          Incident date
          <strong>{formatDate(claim.incidentDate)}</strong>
        </div>
        <div>
          Amount claimed
          <strong>{formatCurrency(claim.amountClaimed)}</strong>
        </div>
        {claim.status === 'settled' && settled !== undefined && (
          <div>
            Settlement paid
            <strong>{formatCurrency(settled)}</strong>
          </div>
        )}
        {claim.status !== 'settled' && claim.status !== 'declined' && policy && (
          <div>
            Payable after excess
            <strong>{formatCurrency(settlementAmount(claim, policy))}</strong>
          </div>
        )}
      </div>

      <p>{claim.description}</p>

      {claim.attachments && claim.attachments.length > 0 && (
        <EvidenceFiles claimId={claim.id} attachments={claim.attachments} />
      )}

      <ol className="timeline">
        {claim.timeline.map((event) => (
          <li key={`${event.status}-${event.at}`}>
            <strong>{claimStatusLabels[event.status]}</strong> · {formatDate(event.at)}
            <br />
            {event.note}
          </li>
        ))}
      </ol>

      {!session && nextStatuses.length > 0 && (
        <div>
          <div className="field">
            <label htmlFor={noteId}>Handler note (optional)</label>
            <input
              id={noteId}
              type="text"
              value={note}
              placeholder="Added to the timeline with the next step"
              onChange={(event) => setNote(event.target.value)}
            />
          </div>
          <div className="button-row">
            <span className="field__help">Claim handling actions:</span>
            {nextStatuses.map((status) => (
              <button
                key={status}
                type="button"
                className={
                  status === 'declined' ? 'button button--danger' : 'button button--secondary'
                }
                onClick={() => {
                  onAdvance(status, note.trim())
                  setNote('')
                }}
              >
                Mark as {claimStatusLabels[status].toLowerCase()}
              </button>
            ))}
          </div>
        </div>
      )}
    </article>
  )
}
