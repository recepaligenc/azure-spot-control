/**
 * The mark the ingest handler leaves on a request to say IT RAN — owned here, read here, named nowhere else.
 *
 * A symbol rather than a property name, and its own module rather than the controller, so the observer can import
 * it without importing the controller. The global exception filter never sees it: it publishes the SET of marks a
 * request carries and knows what none of them mean (review, 2026-08-31 — an earlier version had the filter read
 * this field by name, which was the coupling the port exists to prevent).
 */
export const INGEST_HANDLED = Symbol('mt-events.ingest-handled');
