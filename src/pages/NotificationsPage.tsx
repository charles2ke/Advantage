import { formatDate } from '../domain/format'
import { navigate } from '../router'
import { useApp } from '../state/AppContext'
import { activeNotifications } from '../state/selectors'

/** Everything that needs the customer's attention, until they dismiss it. */
export function NotificationsPage() {
  const { state, dispatch } = useApp()
  const notifications = activeNotifications(state, new Date())

  return (
    <div className="page">
      <header className="page__header">
        <h1>Alerts</h1>
        <p>Quotes about to expire, renewals, payments and news about your claims.</p>
      </header>
      {notifications.length === 0 ? (
        <div className="card empty-state">
          <p>You are up to date. There is nothing that needs your attention.</p>
        </div>
      ) : (
        <>
          <div className="button-row">
            <button
              type="button"
              className="button button--ghost"
              onClick={() => {
                const ids = notifications.map(({ id }) => id)
                for (let index = 0; index < ids.length; index += 100) {
                  dispatch({ type: 'notifications/dismissed', ids: ids.slice(index, index + 100) })
                }
              }}
            >
              Dismiss all
            </button>
          </div>
          <ul className="notifications">
            {notifications.map((notification) => (
              <li className="card" key={notification.id}>
                <h2>{notification.title}</h2>
                <p>{notification.message}</p>
                <p className="field__help">{formatDate(notification.at)}</p>
                <div className="button-row">
                  <button
                    type="button"
                    className="button button--small"
                    aria-label={`Open: ${notification.title}`}
                    onClick={() => navigate(notification.path)}
                  >
                    Open
                  </button>
                  <button
                    type="button"
                    className="button button--secondary button--small"
                    aria-label={`Dismiss: ${notification.title}`}
                    onClick={() =>
                      dispatch({ type: 'notifications/dismissed', ids: [notification.id] })
                    }
                  >
                    Dismiss
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  )
}
