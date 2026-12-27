(function (global) {
  "use strict";

  /* ==========================================================================
   * Champaran Kitchen — Customer Read-Only Menu API (Phase 2E.3)
   * --------------------------------------------------------------------------
   * Exposes window.ChamparanMenuApi using ONLY public/anonymous SELECT
   * permissions already granted by Supabase RLS (Migration 002):
   *   - public.thalis (SELECT)
   *   - public.thali_contents (SELECT)
   *   - public.thali_availability (SELECT)
   *   - public.service_schedules (SELECT)
   *   - storage.objects bucket 'thali-images' (SELECT / public URL)
   *
   * STRICT READ-ONLY:
   *   - Never writes to Supabase.
   *   - Never calls auth, owner RPCs, or order-submission RPCs.
   *   - Never reads, writes, clears, or modifies localStorage.
   * ========================================================================== */

  var TIMEZONE = "Asia/Kolkata";
  var IMAGE_BUCKET = "thali-images";

  var EXPECTED_THALI_META = {
    "veg-thali": { category: "veg", hasSeparate: true },
    "egg-thali": { category: "egg", hasSeparate: false },
    "chicken-thali": { category: "chicken", hasSeparate: false },
    "mutton-thali": { category: "mutton", hasSeparate: false },
  };
  var VALID_MANUAL_STATUS = {
    auto: true,
    closed: true,
  };
  var PRICE_STRING_RE = /^(\d+(\.\d+)?|\.\d+)$/;

  var MAX_IMAGE_PATH_LENGTH = 500;
  var TIME_RE = /^([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$/;
  var UNSAFE_SCHEME_RE = /^\s*(javascript|data|vbscript|file):/i;
  var HTTPS_URL_RE = /^https:\/\/[a-z0-9][a-z0-9.-]*(:[0-9]+)?(\/[^\s]*)?$/i;
  var RELATIVE_IMAGE_PATH_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/;
  var PUBLIC_STORAGE_PATH_PREFIX =
    "/storage/v1/object/public/" + IMAGE_BUCKET + "/";

  function getClient() {
    var wrapper = global.ChamparanSupabase;
    if (!wrapper) return null;
    if (typeof wrapper.getClient === "function") {
      return wrapper.getClient() || null;
    }
    return wrapper.client || null;
  }

  function formatError(err, fallbackMessage) {
    if (typeof err === "string" && err.trim()) {
      return err.trim();
    }
    if (err && typeof err.message === "string" && err.message.trim()) {
      return err.message.trim();
    }
    return fallbackMessage || "Unable to load the live menu right now.";
  }

  function isKnownThaliId(id) {
    return (
      typeof id === "string" &&
      Object.prototype.hasOwnProperty.call(EXPECTED_THALI_META, id)
    );
  }

  function parseDbPrice(rawPrice) {
    if (rawPrice === null || rawPrice === undefined || rawPrice === "") {
      return { ok: true, value: null };
    }
    if (typeof rawPrice === "number") {
      if (!Number.isFinite(rawPrice) || rawPrice < 0) {
        return { ok: false };
      }
      return { ok: true, value: Math.round(rawPrice * 100) / 100 };
    }
    if (typeof rawPrice === "string") {
      var trimmed = rawPrice.trim();
      if (trimmed === "") return { ok: true, value: null };
      if (!PRICE_STRING_RE.test(trimmed)) return { ok: false };
      var num = Number(trimmed);
      if (!Number.isFinite(num) || num < 0) return { ok: false };
      return { ok: true, value: Math.round(num * 100) / 100 };
    }
    return { ok: false };
  }

  function dbTimeToUiTime(dbTime) {
    if (typeof dbTime !== "string") return "";
    var trimmed = dbTime.trim();
    if (!trimmed || !TIME_RE.test(trimmed)) return "";
    return trimmed.slice(0, 5);
  }

  function parseHttpsOrigin(rawUrl) {
    if (typeof rawUrl !== "string") return null;
    var trimmed = rawUrl.trim();
    if (!trimmed || UNSAFE_SCHEME_RE.test(trimmed)) return null;
    try {
      var parsed = new URL(trimmed);
      if (parsed.protocol !== "https:") return null;
      if (parsed.username || parsed.password) return null;
      return parsed.origin.toLowerCase();
    } catch (_err) {
      return null;
    }
  }

  function getAllowedStorageOrigin(client) {
    var config = global.CHAMPARAN_CONFIG;
    if (config && typeof config.supabaseUrl === "string") {
      var configOrigin = parseHttpsOrigin(config.supabaseUrl);
      if (configOrigin) return configOrigin;
    }
    if (client && typeof client.supabaseUrl === "string") {
      var clientOrigin = parseHttpsOrigin(client.supabaseUrl);
      if (clientOrigin) return clientOrigin;
    }
    if (
      client &&
      client.storage &&
      typeof client.storage.from === "function"
    ) {
      try {
        var probe = client.storage.from(IMAGE_BUCKET).getPublicUrl("origin-check");
        if (probe && probe.data && typeof probe.data.publicUrl === "string") {
          return parseHttpsOrigin(probe.data.publicUrl);
        }
      } catch (_err) {
        return null;
      }
    }
    return null;
  }

  function hasPathTraversal(pathname) {
    if (pathname.indexOf("..") !== -1 || pathname.indexOf("\\") !== -1) {
      return true;
    }
    try {
      var decoded = decodeURIComponent(pathname);
      return decoded.indexOf("..") !== -1 || decoded.indexOf("\\") !== -1;
    } catch (_err) {
      return true;
    }
  }

  function isAllowedStoragePublicUrl(rawUrl, allowedOrigin) {
    if (!allowedOrigin || typeof rawUrl !== "string") return false;
    var trimmed = rawUrl.trim();
    if (!trimmed || trimmed.length > MAX_IMAGE_PATH_LENGTH) return false;
    if (UNSAFE_SCHEME_RE.test(trimmed)) return false;
    if (!HTTPS_URL_RE.test(trimmed)) return false;
    try {
      var parsed = new URL(trimmed);
      if (parsed.protocol !== "https:") return false;
      if (parsed.username || parsed.password) return false;
      if (parsed.origin.toLowerCase() !== allowedOrigin) return false;
      if (parsed.pathname.indexOf(PUBLIC_STORAGE_PATH_PREFIX) !== 0) {
        return false;
      }
      if (hasPathTraversal(parsed.pathname)) return false;
      return true;
    } catch (_err) {
      return false;
    }
  }

  function isSafeRelativeStoragePath(imagePath) {
    if (typeof imagePath !== "string") return false;
    var trimmed = imagePath.trim();
    if (!trimmed || trimmed.length > MAX_IMAGE_PATH_LENGTH) return false;
    if (UNSAFE_SCHEME_RE.test(trimmed)) return false;
    if (trimmed.indexOf("..") !== -1 || trimmed.indexOf("\\") !== -1) {
      return false;
    }
    return RELATIVE_IMAGE_PATH_RE.test(trimmed);
  }

  function getPublicImageUrl(imagePath) {
    if (typeof imagePath !== "string") return null;
    var trimmed = imagePath.trim();
    if (!trimmed || trimmed.length > MAX_IMAGE_PATH_LENGTH) return null;
    if (UNSAFE_SCHEME_RE.test(trimmed)) return null;

    var client = getClient();
    var allowedOrigin = getAllowedStorageOrigin(client);
    if (!allowedOrigin) return null;

    if (HTTPS_URL_RE.test(trimmed)) {
      return isAllowedStoragePublicUrl(trimmed, allowedOrigin)
        ? trimmed
        : null;
    }

    if (!isSafeRelativeStoragePath(trimmed)) return null;
    if (
      !client ||
      !client.storage ||
      typeof client.storage.from !== "function"
    ) {
      return null;
    }
    try {
      var res = client.storage.from(IMAGE_BUCKET).getPublicUrl(trimmed);
      if (
        res &&
        res.data &&
        typeof res.data.publicUrl === "string" &&
        isAllowedStoragePublicUrl(res.data.publicUrl, allowedOrigin)
      ) {
        return res.data.publicUrl.trim();
      }
      return null;
    } catch (_err) {
      return null;
    }
  }

  function latestTimestamp(timestamps) {
    var latestMs = null;
    var latestIso = null;
    for (var i = 0; i < timestamps.length; i += 1) {
      var ts = timestamps[i];
      if (typeof ts !== "string" || !ts.trim()) continue;
      var parsed = Date.parse(ts);
      if (!Number.isFinite(parsed)) continue;
      if (latestMs === null || parsed > latestMs) {
        latestMs = parsed;
        latestIso = ts;
      }
    }
    return latestIso;
  }

  function normalizePublicMenuRows(
    thaliRows,
    contentRows,
    availabilityRows,
    scheduleRows
  ) {
    if (!Array.isArray(thaliRows) || thaliRows.length === 0) {
      return { ok: false, error: "Menu data is currently unavailable." };
    }
    if (!Array.isArray(contentRows)) {
      return { ok: false, error: "Thali contents data is currently unavailable." };
    }
    if (!Array.isArray(availabilityRows)) {
      return { ok: false, error: "Availability data is currently unavailable." };
    }
    if (!Array.isArray(scheduleRows)) {
      return { ok: false, error: "Service schedule data is currently unavailable." };
    }

    var contentsMap = {};
    for (var c = 0; c < contentRows.length; c += 1) {
      var crow = contentRows[c];
      if (!crow || typeof crow !== "object") continue;
      if (!isKnownThaliId(crow.thali_id)) continue;
      if (!contentsMap[crow.thali_id]) {
        contentsMap[crow.thali_id] = { lunch: [], dinner: [], shared: [] };
      }
      var scope = crow.service_scope;
      var itemName =
        typeof crow.item_name === "string" ? crow.item_name.trim() : "";
      if (!itemName) continue;
      if (scope === "lunch" || scope === "dinner" || scope === "shared") {
        contentsMap[crow.thali_id][scope].push(itemName);
      }
    }

    var availMap = {};
    var allTimestamps = [];
    for (var a = 0; a < availabilityRows.length; a += 1) {
      var arow = availabilityRows[a];
      if (!arow || typeof arow !== "object") continue;
      if (!isKnownThaliId(arow.thali_id)) {
        return { ok: false, error: "Unexpected availability entry received." };
      }
      if (arow.service_id !== "lunch" && arow.service_id !== "dinner") {
        return { ok: false, error: "Unexpected availability service received." };
      }
      if (!availMap[arow.thali_id]) {
        availMap[arow.thali_id] = {};
      }
      if (
        Object.prototype.hasOwnProperty.call(
          availMap[arow.thali_id],
          arow.service_id
        )
      ) {
        return { ok: false, error: "Duplicate availability data received." };
      }
      // Fail closed: only explicit "available" marks a thali orderable.
      availMap[arow.thali_id][arow.service_id] =
        arow.status === "available" ? "available" : "sold_out";
      if (arow.updated_at) allTimestamps.push(arow.updated_at);
    }

    var thalis = [];
    var seenIds = {};
    for (var t = 0; t < thaliRows.length; t += 1) {
      var trow = thaliRows[t];
      if (!trow || typeof trow !== "object" || !isKnownThaliId(trow.id)) {
        return { ok: false, error: "Unexpected menu item received." };
      }
      if (seenIds[trow.id]) {
        return { ok: false, error: "Duplicate menu item received." };
      }
      seenIds[trow.id] = true;

      var expectedMeta = EXPECTED_THALI_META[trow.id];
      if (
        trow.category !== expectedMeta.category ||
        typeof trow.has_separate_service_contents !== "boolean" ||
        trow.has_separate_service_contents !== expectedMeta.hasSeparate
      ) {
        return { ok: false, error: "Malformed menu item metadata received." };
      }

      var trimmedName = typeof trow.name === "string" ? trow.name.trim() : "";
      if (!trimmedName) {
        return { ok: false, error: "A menu item is missing its name." };
      }

      var parsedPriceRes = parseDbPrice(trow.price_inr);
      if (!parsedPriceRes.ok) {
        return { ok: false, error: "Malformed price data received." };
      }

      if (trow.updated_at) allTimestamps.push(trow.updated_at);

      var rawImagePath =
        typeof trow.image_path === "string" && trow.image_path.trim()
          ? trow.image_path.trim()
          : null;
      var avail = availMap[trow.id] || {};
      var thaliContents = contentsMap[trow.id] || {
        lunch: [],
        dinner: [],
        shared: [],
      };
      var hasSeparate = expectedMeta.hasSeparate;

      var normalizedThali = {
        id: trow.id,
        category: expectedMeta.category,
        name: trimmedName,
        description:
          typeof trow.description === "string" ? trow.description.trim() : "",
        hasSeparateServiceContents: hasSeparate,
        price: parsedPriceRes.value,
        imageSrc: getPublicImageUrl(rawImagePath),
        imagePath: rawImagePath,
        imagePlaceholderPath:
          typeof trow.image_placeholder_path === "string"
            ? trow.image_placeholder_path
            : "",
        availability: {
          // Fail closed when availability row is missing or non-"available".
          lunch: avail.lunch === "available" ? "available" : "sold_out",
          dinner: avail.dinner === "available" ? "available" : "sold_out",
        },
      };

      if (hasSeparate) {
        normalizedThali.contentsByService = {
          lunch: thaliContents.lunch,
          dinner: thaliContents.dinner,
        };
      } else {
        normalizedThali.sharedContents = thaliContents.shared;
      }

      thalis.push(normalizedThali);
    }

    if (thalis.length !== 4) {
      return {
        ok: false,
        error: "Incomplete menu data received from the server.",
      };
    }

    var schedule = {};
    for (var s = 0; s < scheduleRows.length; s += 1) {
      var srow = scheduleRows[s];
      if (!srow || typeof srow !== "object") {
        return { ok: false, error: "Malformed schedule entry received." };
      }
      if (srow.service_id !== "lunch" && srow.service_id !== "dinner") {
        return { ok: false, error: "Unexpected schedule service received." };
      }
      if (Object.prototype.hasOwnProperty.call(schedule, srow.service_id)) {
        return { ok: false, error: "Duplicate schedule data received." };
      }
      if (typeof srow.enabled !== "boolean") {
        return { ok: false, error: "Malformed schedule status received." };
      }
      if (
        typeof srow.manual_status !== "string" ||
        !VALID_MANUAL_STATUS[srow.manual_status]
      ) {
        return { ok: false, error: "Malformed schedule override received." };
      }

      var openValid =
        srow.open_time === null ||
        srow.open_time === undefined ||
        (typeof srow.open_time === "string" &&
          (srow.open_time.trim() === "" || TIME_RE.test(srow.open_time.trim())));
      var closeValid =
        srow.close_time === null ||
        srow.close_time === undefined ||
        (typeof srow.close_time === "string" &&
          (srow.close_time.trim() === "" || TIME_RE.test(srow.close_time.trim())));
      if (!openValid || !closeValid) {
        return { ok: false, error: "Malformed schedule timing received." };
      }

      if (srow.updated_at) allTimestamps.push(srow.updated_at);
      schedule[srow.service_id] = {
        id: srow.service_id,
        label:
          typeof srow.label === "string" && srow.label.trim()
            ? srow.label.trim()
            : srow.service_id === "lunch"
              ? "Lunch"
              : "Dinner",
        enabled: srow.enabled,
        manualStatus: srow.manual_status,
        openTime: dbTimeToUiTime(srow.open_time),
        closeTime: dbTimeToUiTime(srow.close_time),
      };
    }

    if (!schedule.lunch || !schedule.dinner) {
      return {
        ok: false,
        error: "Incomplete schedule data received from the server.",
      };
    }

    return {
      ok: true,
      data: {
        meta: {
          timezone: TIMEZONE,
          updatedAt: latestTimestamp(allTimestamps),
          source: "supabase",
        },
        thalis: thalis,
        schedule: {
          lunch: schedule.lunch,
          dinner: schedule.dinner,
        },
      },
    };
  }

  async function loadPublicMenu() {
    var client = getClient();
    if (!client) {
      return {
        ok: false,
        error: "Menu service is not configured right now.",
      };
    }

    try {
      var results = await Promise.all([
        client
          .from("thalis")
          .select(
            "id, category, name, description, has_separate_service_contents, price_inr, image_path, image_placeholder_path, sort_order, updated_at"
          )
          .order("sort_order", { ascending: true }),
        client
          .from("thali_contents")
          .select("thali_id, service_scope, item_name, sort_order, created_at")
          .order("sort_order", { ascending: true })
          .order("created_at", { ascending: true }),
        client
          .from("thali_availability")
          .select("thali_id, service_id, status, updated_at"),
        client
          .from("service_schedules")
          .select(
            "service_id, label, enabled, manual_status, open_time, close_time, timezone, updated_at"
          ),
      ]);

      var thalisRes = results[0];
      var contentsRes = results[1];
      var availRes = results[2];
      var schedulesRes = results[3];

      if (thalisRes.error) {
        return {
          ok: false,
          error:
            "Could not load menu items: " + formatError(thalisRes.error),
        };
      }
      if (contentsRes.error) {
        return {
          ok: false,
          error:
            "Could not load thali contents: " + formatError(contentsRes.error),
        };
      }
      if (availRes.error) {
        return {
          ok: false,
          error:
            "Could not load availability: " + formatError(availRes.error),
        };
      }
      if (schedulesRes.error) {
        return {
          ok: false,
          error:
            "Could not load service timings: " +
            formatError(schedulesRes.error),
        };
      }

      return normalizePublicMenuRows(
        thalisRes.data,
        contentsRes.data,
        availRes.data,
        schedulesRes.data
      );
    } catch (err) {
      return {
        ok: false,
        error:
          "Unable to connect to the live menu right now. " +
          formatError(err, "Please check your connection and try again."),
      };
    }
  }

  global.ChamparanMenuApi = {
    TIMEZONE: TIMEZONE,
    IMAGE_BUCKET: IMAGE_BUCKET,
    loadPublicMenu: loadPublicMenu,
    getPublicImageUrl: getPublicImageUrl,
    dbTimeToUiTime: dbTimeToUiTime,
    normalizePublicMenuRows: normalizePublicMenuRows,
  };
})(window);
