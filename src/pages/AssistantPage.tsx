import { useEffect, useRef, useState, type FormEvent } from 'react'
import { greeting, respond, type AssistantReply } from '../domain/assistant'
import { navigate } from '../router'
import { useApp } from '../state/AppContext'
import { useClaimDraft } from '../state/claimDraft'

type Turn = { from: 'customer'; text: string } | { from: 'assistant'; reply: AssistantReply }

/** A conversation that answers questions and leads to the right form. It runs in the browser. */
export function AssistantPage() {
  const { state } = useApp()
  const { setDraft } = useClaimDraft()
  const [turns, setTurns] = useState<Turn[]>(() => [
    { from: 'assistant', reply: greeting(state.settings.brandName) },
  ])
  const [message, setMessage] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const log = useRef<HTMLOListElement>(null)
  const latest = turns.findLast((turn) => turn.from === 'assistant')?.reply

  useEffect(() => {
    if (turns.length > 1) {
      log.current?.lastElementChild?.scrollIntoView?.({ block: 'nearest' })
    }
  }, [turns])

  function say(text: string) {
    if (!text.trim() || !latest) {
      return
    }
    const reply = respond(latest.conversation, text, state, new Date())
    if (reply.claim) {
      setDraft(reply.claim)
    }
    setTurns((current) => [...current, { from: 'customer', text }, { from: 'assistant', reply }])
    setMessage('')
    input.current?.focus()
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    say(message)
  }

  return (
    <div className="page">
      <header className="page__header">
        <h1>Assistant</h1>
        <p>
          Ask about your cover, payments or claims. Answers come from your own records and are not
          sent anywhere.
        </p>
      </header>
      <section className="card">
        <ol className="chat" role="log" aria-label="Conversation" ref={log}>
          {turns.map((turn, index) => (
            <li key={index} className={`chat__turn chat__turn--${turn.from}`}>
              <span className="visually-hidden">
                {turn.from === 'assistant' ? 'Assistant: ' : 'You: '}
              </span>
              {turn.from === 'customer' ? (
                turn.text
              ) : (
                <>
                  {turn.reply.text}
                  {turn.reply.links.length > 0 && (
                    <span className="chat__links">
                      {turn.reply.links.map((link) => (
                        <button
                          key={link.path}
                          type="button"
                          className="button button--small"
                          onClick={() => {
                            if (turn.reply.claim) {
                              setDraft(turn.reply.claim)
                            }
                            navigate(link.path)
                          }}
                        >
                          {link.label}
                        </button>
                      ))}
                    </span>
                  )}
                </>
              )}
            </li>
          ))}
        </ol>
        {latest && latest.options.length > 0 && (
          <div className="button-row">
            {latest.options.map((option) => (
              <button
                key={option}
                type="button"
                className="button button--secondary button--small"
                onClick={() => say(option)}
              >
                {option}
              </button>
            ))}
          </div>
        )}
        <form className="chat__form" onSubmit={submit}>
          <label className="visually-hidden" htmlFor="assistantMessage">
            Your message
          </label>
          <input
            id="assistantMessage"
            type="text"
            autoComplete="off"
            placeholder="Type your message"
            ref={input}
            value={message}
            onChange={(event) => setMessage(event.target.value)}
          />
          <button type="submit" className="button">
            Send
          </button>
        </form>
      </section>
    </div>
  )
}
