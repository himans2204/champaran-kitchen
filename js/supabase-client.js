(function (global) {
  "use strict";

  /* ==========================================================================
   * Champaran Kitchen — Supabase Client Initialization (Phase 2C Prep)
   * --------------------------------------------------------------------------
   * Initializes the Supabase browser client from window.CHAMPARAN_CONFIG when
   * both the pinned CDN library and valid public config values are present.
   *
   * Degrades gracefully when unconfigured so the existing localStorage
   * frontend continues working without errors.
   * ========================================================================== */

  const PLACEHOLDER_URL = "YOUR_SUPABASE_PROJECT_URL";
  const PLACEHOLDER_KEY = "YOUR_SUPABASE_PUBLISHABLE_KEY";

  function isNonEmptyString(value) {
    return typeof value === "string" && value.trim().length > 0;
  }

  function isValidConfig(config) {
    if (!config || typeof config !== "object") {
      return { ok: false, reason: "missing_config" };
    }

    const url = isNonEmptyString(config.supabaseUrl)
      ? config.supabaseUrl.trim()
      : "";
    const key = isNonEmptyString(config.supabasePublishableKey)
      ? config.supabasePublishableKey.trim()
      : "";

    if (!url || !key || url === PLACEHOLDER_URL || key === PLACEHOLDER_KEY) {
      return { ok: false, reason: "unconfigured" };
    }

    if (!/^https:\/\/[a-z0-9.-]+/i.test(url)) {
      return { ok: false, reason: "invalid_url" };
    }

    return { ok: true, url: url, key: key };
  }

  const configCheck = isValidConfig(global.CHAMPARAN_CONFIG);
  let client = null;
  let statusReason = null;

  if (!configCheck.ok) {
    statusReason = configCheck.reason;
  } else if (
    !global.supabase ||
    typeof global.supabase.createClient !== "function"
  ) {
    statusReason = "missing_sdk";
  } else {
    try {
      client = global.supabase.createClient(configCheck.url, configCheck.key, {
        auth: {
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: false,
        },
      });
    } catch (_err) {
      client = null;
      statusReason = "init_error";
    }
  }

  global.ChamparanSupabase = {
    isConfigured: client !== null,
    reason: statusReason,
    client: client,
    getClient: function () {
      return client;
    },
  };
})(window);
