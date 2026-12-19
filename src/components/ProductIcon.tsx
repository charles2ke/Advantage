import type { ReactNode } from 'react'
import type { ProductId } from '../domain/types'

/** Simple line illustrations, one per insurance type, drawn on a 48×48 grid. */
const illustrations: Record<ProductId, ReactNode> = {
  auto: (
    <>
      <path d="M8 30v-6l5-9a3 3 0 0 1 2.6-1.5h16.8A3 3 0 0 1 35 15l5 9v6a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2Z" />
      <path d="M10 24h28" />
      <path d="M17 14l-2 10M31 14l2 10" />
      <circle cx="15" cy="32" r="4" className="product-icon__fill" />
      <circle cx="33" cy="32" r="4" className="product-icon__fill" />
    </>
  ),
  home: (
    <>
      <path d="M7 23 24 9l17 14" />
      <path d="M11 20v19h26V20" />
      <path d="M20 39V28h8v11" className="product-icon__fill" />
      <path d="M32 13v-3h4v6.5" />
    </>
  ),
  life: (
    <>
      <path
        d="M24 38S9 29.5 9 19.5A7.5 7.5 0 0 1 24 15a7.5 7.5 0 0 1 15 4.5C39 29.5 24 38 24 38Z"
        className="product-icon__fill"
      />
      <path d="M14 23h5l2.5-4 4 8 2.5-4h6" />
    </>
  ),
  travel: (
    <>
      <path
        d="M40 24c0-1.7-1.3-3-3-3h-9L20 9h-4l4 12h-8l-3-4H6l2 7-2 7h3l3-4h8l-4 12h4l8-12h9c1.7 0 3-1.3 3-3Z"
        transform="rotate(-30 24 24)"
        className="product-icon__fill"
      />
    </>
  ),
}

export function ProductIcon({ productId, size = 48 }: { productId: ProductId; size?: number }) {
  return (
    <span className={`product-icon product-icon--${productId}`} data-testid={`product-icon-${productId}`}>
      <svg
        viewBox="0 0 48 48"
        width={size}
        height={size}
        aria-hidden="true"
        focusable="false"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.25"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {illustrations[productId]}
      </svg>
    </span>
  )
}
