// The API address people use from their own computers (the command line, curl), as opposed to CRATON_API_URL, which may be a private one
// between containers. Fixed when the site is built (next.config.mjs), so static pages and browser code show the same address.
export const PUBLIC_API = (process.env.NEXT_PUBLIC_CRATON_PUBLIC_API_URL || "http://localhost:4000").replace(/\/+$/, "");
