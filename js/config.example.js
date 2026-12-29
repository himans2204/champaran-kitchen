/* ============================================================================
 * Champaran Kitchen — Public Supabase Configuration Template
 * ----------------------------------------------------------------------------
 * Copy this file to `js/config.js` (gitignored) and fill in your own
 * public Supabase Project URL and public publishable key.
 *
 * SECURITY:
 *   - Only public browser-safe values belong here.
 *   - NEVER put a service_role key, secret key, or database password in
 *     any frontend file.
 * ============================================================================ */

window.CHAMPARAN_CONFIG = {
  supabaseUrl: "YOUR_SUPABASE_PROJECT_URL",
  supabasePublishableKey: "YOUR_SUPABASE_PUBLISHABLE_KEY",
  // Public Cloudflare Turnstile site key (NOT the secret key).
  // For isolated staging testing, Cloudflare's official always-pass test key is:
  //   "1x00000000000000000000AA"
  // Replace with your real domain-scoped site key before production launch.
  turnstileSiteKey: "YOUR_TURNSTILE_SITE_KEY",
};
