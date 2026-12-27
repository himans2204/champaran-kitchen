(function (global) {
  "use strict";

  /* ==========================================================================
   * Champaran Kitchen — Owner Authentication Gate (Phase 2D)
   * --------------------------------------------------------------------------
   * - Requires configured Supabase client (never falls back to open dashboard).
   * - Restores existing session via getSession() on load.
   * - Verifies active owner role in public.owner_users (is_active = true AND
   *   role = 'owner'). Blocks staff, inactive, or missing records immediately.
   * - Never exposes internal database errors or credentials.
   * - Logout calls signOut() only; never clears all localStorage or touches
   *   existing menu/cart localStorage keys.
   * ========================================================================== */

  const GENERIC_LOGIN_ERROR = "Invalid email or password. Please try again.";
  const GENERIC_AUTH_ERROR =
    "Unable to complete sign-in right now. Please try again.";
  const GENERIC_UNAUTHORIZED_ERROR =
    "This account is not authorized to access the owner dashboard.";

  const authView = document.getElementById("owner-auth-view");
  const checkingCard = document.getElementById("owner-auth-checking");
  const unconfiguredCard = document.getElementById("owner-auth-unconfigured");
  const loginCard = document.getElementById("owner-auth-login");
  const loginForm = document.getElementById("owner-login-form");
  const emailInput = document.getElementById("owner-login-email");
  const passwordInput = document.getElementById("owner-login-password");
  const loginSubmitBtn = document.getElementById("owner-login-submit");
  const authErrorBox = document.getElementById("owner-auth-error");

  const dashboardShell = document.getElementById("owner-dashboard-shell");
  const signedInUserEl = document.getElementById("owner-signed-in-user");
  const signOutBtn = document.getElementById("btn-owner-sign-out");

  let activeClient = null;
  let dashboardActive = false;
  let authSub = null;
  let isCheckingUser = false;
  let preserveUnauthorizedError = false;
  let pendingCheckTimer = null;

  function cancelPendingAuthCheck() {
    if (pendingCheckTimer !== null) {
      global.clearTimeout(pendingCheckTimer);
      pendingCheckTimer = null;
    }
  }

  function showAuthState(stateName, errorMessage) {
    if (dashboardShell) {
      dashboardShell.hidden = stateName !== "authenticated";
    }
    if (authView) {
      authView.hidden = stateName === "authenticated";
    }
    if (checkingCard) {
      checkingCard.hidden = stateName !== "checking";
    }
    if (unconfiguredCard) {
      unconfiguredCard.hidden = stateName !== "unconfigured";
    }
    if (loginCard) {
      loginCard.hidden = stateName !== "login";
    }

    if (authErrorBox) {
      if (errorMessage) {
        authErrorBox.textContent = errorMessage;
        authErrorBox.hidden = false;
      } else {
        authErrorBox.textContent = "";
        authErrorBox.hidden = true;
      }
    }
  }

  function teardownDashboard() {
    if (signedInUserEl) {
      signedInUserEl.textContent = "";
    }
    if (
      dashboardActive &&
      global.ChamparanOwnerDashboard &&
      typeof global.ChamparanOwnerDashboard.destroy === "function"
    ) {
      global.ChamparanOwnerDashboard.destroy();
    }
    dashboardActive = false;
  }

  function activateDashboard(user, ownerRow) {
    if (signedInUserEl) {
      const label =
        ownerRow && ownerRow.display_name && ownerRow.display_name.trim()
          ? ownerRow.display_name.trim()
          : user && user.email
          ? user.email
          : "Owner";
      signedInUserEl.textContent = "Signed in: " + label;
    }

    showAuthState("authenticated", "");

    if (
      !dashboardActive &&
      global.ChamparanOwnerDashboard &&
      typeof global.ChamparanOwnerDashboard.init === "function"
    ) {
      global.ChamparanOwnerDashboard.init();
      dashboardActive = true;
    }
  }

  async function verifyOwnerRecord(client, userId) {
    if (!userId || typeof userId !== "string") {
      return { authorized: false };
    }
    try {
      const result = await client
        .from("owner_users")
        .select("user_id, role, display_name, is_active")
        .eq("user_id", userId)
        .maybeSingle();

      if (result.error || !result.data) {
        return { authorized: false };
      }

      const row = result.data;
      if (row.is_active === true && row.role === "owner") {
        return { authorized: true, row: row };
      }

      // Block staff, inactive users, and any unexpected role values
      return { authorized: false };
    } catch (_err) {
      return { authorized: false };
    }
  }

  async function safeSignOut(client) {
    try {
      await client.auth.signOut();
    } catch (_err) {
      // Ignore network/signOut error while still clearing UI access
    }
  }

  async function handleAuthorizedSession(session, showErrorOnReject) {
    if (!activeClient || isCheckingUser) return;
    if (!session || !session.user || !session.user.id) {
      teardownDashboard();
      showAuthState("login", showErrorOnReject ? GENERIC_LOGIN_ERROR : "");
      return;
    }

    isCheckingUser = true;
    try {
      const check = await verifyOwnerRecord(activeClient, session.user.id);
      if (!check.authorized) {
        preserveUnauthorizedError = true;
        teardownDashboard();
        showAuthState("login", GENERIC_UNAUTHORIZED_ERROR);
        await safeSignOut(activeClient);
        return;
      }
      preserveUnauthorizedError = false;
      activateDashboard(session.user, check.row);
    } finally {
      isCheckingUser = false;
    }
  }

  function setFormBusy(isBusy) {
    if (loginSubmitBtn) {
      loginSubmitBtn.disabled = isBusy;
      loginSubmitBtn.textContent = isBusy ? "Signing In..." : "Sign In";
    }
    if (emailInput) emailInput.disabled = isBusy;
    if (passwordInput) passwordInput.disabled = isBusy;
  }

  async function handleLoginSubmit(event) {
    event.preventDefault();
    cancelPendingAuthCheck();
    preserveUnauthorizedError = false;
    if (!activeClient) {
      showAuthState("unconfigured", "");
      return;
    }

    const email = emailInput ? emailInput.value.trim() : "";
    const password = passwordInput ? passwordInput.value : "";

    // Always clear password input immediately after reading it
    if (passwordInput) {
      passwordInput.value = "";
    }

    if (!email || !password) {
      showAuthState("login", GENERIC_LOGIN_ERROR);
      if (emailInput && !email) emailInput.focus();
      else if (passwordInput) passwordInput.focus();
      return;
    }

    setFormBusy(true);
    try {
      const result = await activeClient.auth.signInWithPassword({
        email: email,
        password: password,
      });

      if (result.error || !result.data || !result.data.session) {
        showAuthState("login", GENERIC_LOGIN_ERROR);
        return;
      }

      await handleAuthorizedSession(result.data.session, true);
    } catch (_err) {
      showAuthState("login", GENERIC_AUTH_ERROR);
    } finally {
      setFormBusy(false);
    }
  }

  async function handleSignOutClick() {
    cancelPendingAuthCheck();
    preserveUnauthorizedError = false;
    if (!activeClient) {
      teardownDashboard();
      showAuthState("unconfigured", "");
      return;
    }

    if (signOutBtn) signOutBtn.disabled = true;
    try {
      teardownDashboard();
      await safeSignOut(activeClient);
      showAuthState("login", "");
      if (emailInput) emailInput.focus();
    } finally {
      if (signOutBtn) signOutBtn.disabled = false;
    }
  }

  async function bootstrap() {
    const supa = global.ChamparanSupabase;
    if (
      !supa ||
      supa.isConfigured !== true ||
      typeof supa.getClient !== "function"
    ) {
      teardownDashboard();
      showAuthState("unconfigured", "");
      return;
    }

    activeClient = supa.getClient();
    if (!activeClient || !activeClient.auth) {
      teardownDashboard();
      showAuthState("unconfigured", "");
      return;
    }

    if (loginForm) {
      loginForm.addEventListener("submit", handleLoginSubmit);
    }
    if (signOutBtn) {
      signOutBtn.addEventListener("click", handleSignOutClick);
    }

    showAuthState("checking", "");

    // Listen for auth state changes (including cross-tab sign-out/token loss)
    if (typeof activeClient.auth.onAuthStateChange === "function") {
      const listener = activeClient.auth.onAuthStateChange(function (
        eventName,
        session
      ) {
        if (eventName === "SIGNED_OUT" || !session) {
          cancelPendingAuthCheck();
          teardownDashboard();
          if (preserveUnauthorizedError) {
            preserveUnauthorizedError = false;
            showAuthState("login", GENERIC_UNAUTHORIZED_ERROR);
          } else {
            showAuthState("login", "");
          }
        } else if (
          eventName === "TOKEN_REFRESHED" ||
          eventName === "USER_UPDATED"
        ) {
          // Defer verification/signOut outside the Auth event callback to avoid lock contention
          cancelPendingAuthCheck();
          pendingCheckTimer = global.setTimeout(function () {
            pendingCheckTimer = null;
            handleAuthorizedSession(session, false);
          }, 0);
        }
      });
      authSub =
        listener && listener.data && listener.data.subscription
          ? listener.data.subscription
          : null;
    }

    try {
      const sessionResult = await activeClient.auth.getSession();
      if (
        sessionResult.error ||
        !sessionResult.data ||
        !sessionResult.data.session
      ) {
        teardownDashboard();
        showAuthState("login", "");
        return;
      }

      await handleAuthorizedSession(sessionResult.data.session, false);
    } catch (_err) {
      teardownDashboard();
      showAuthState("login", "");
    }
  }

  // Expose minimal hook for cleanup if needed
  global.ChamparanOwnerAuth = {
    _getSubscription: function () {
      return authSub;
    },
  };

  bootstrap();
})(window);
