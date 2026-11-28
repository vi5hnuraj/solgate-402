import Link from 'next/link'

export default function NotFound() {
  return (
    <main className="not-found-shell">
      <section className="not-found-card" aria-labelledby="not-found-title">
        <span className="not-found-code">404 · ROUTE NOT FOUND</span>
        <h1 id="not-found-title">This route is not on the map.</h1>
        <p>The SolGate dashboard is still here. Return to the console to continue testing paid requests and policy enforcement.</p>
        <Link href="/">Return to SolGate</Link>
      </section>
    </main>
  )
}
