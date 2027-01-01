// Who runs this Craton deployment and how to reach them. Set per deployment; nothing is invented
// when they're missing (pages say how to reach the maintainers instead). Server only.

/** General contact, e.g. support@your-domain. */
export const CONTACT_EMAIL = process.env.CRATON_CONTACT_EMAIL || null;
/** A page with a contact form, for a deployment that would rather not publish an address. */
export const CONTACT_URL = process.env.CRATON_CONTACT_URL || null;
/** Where to report vulnerabilities; falls back to the general contact. */
export const SECURITY_EMAIL = process.env.CRATON_SECURITY_EMAIL || CONTACT_EMAIL;

/** The public repository the site's pages point visitors to as an example ("owner/name"), or null when this deployment has none. */
export const FEATURED_REPO = process.env.NEXT_PUBLIC_CRATON_FEATURED_REPO || null;
