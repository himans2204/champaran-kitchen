(function (global) {
  "use strict";

  /* ==========================================================================
   * Champaran Kitchen — Customer Real Order API (Phase 2E.4B)
   * --------------------------------------------------------------------------
   * Exposes window.ChamparanOrderApi to submit orders exclusively via the
   * 8-argument public.place_order(...) Supabase RPC defined in
   * supabase/migrations/202612280001_order_lifecycle_and_idempotency.sql.
   *
   * SECURITY RULES:
   *   - Never sends client-calculated prices, subtotals, delivery fees, totals,
   *     service_id, order_status, payment_status, or availability.
   *   - Never uses service-role credentials.
   *   - Never logs customer PII (name, mobile, delivery address, instructions).
   *   - Never touches localStorage.
   * ========================================================================== */

  var NIL_UUID = "00000000-0000-0000-0000-000000000000";
  var UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  var ORDER_REF_RE = /^CK-\d{8}-[A-Z2-9]{6}$/;
  var MOBILE_RE = /^[6-9][0-9]{9}$/;

  var MIN_NAME_LENGTH = 2;
  var MAX_NAME_LENGTH = 120;
  var MIN_ADDRESS_LENGTH = 10;
  var MAX_ADDRESS_LENGTH = 500;
  var MAX_INSTRUCTIONS_LENGTH = 500;
  var MAX_ITEM_ENTRIES = 10;
  var MIN_QTY = 1;
  var MAX_QTY = 25;

  function getClient() {
    var wrapper = global.ChamparanSupabase;
    if (!wrapper) return null;
    if (typeof wrapper.getClient === "function") {
      return wrapper.getClient() || null;
    }
    return wrapper.client || null;
  }

  function isPlainObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  function isValidIdempotencyKey(value) {
    if (typeof value !== "string") return false;
    var trimmed = value.trim();
    if (!UUID_RE.test(trimmed)) return false;
    return trimmed.toLowerCase() !== NIL_UUID;
  }

  function generateIdempotencyKey() {
    if (
      global.crypto &&
      typeof global.crypto.randomUUID === "function"
    ) {
      var key = global.crypto.randomUUID();
      if (isValidIdempotencyKey(key)) {
        return key.toLowerCase();
      }
    }
    return null;
  }

  function normalizeMobile(raw) {
    if (typeof raw !== "string") return "";
    var digits = raw.replace(/[\s\-()]/g, "");
    if (digits.indexOf("+91") === 0) {
      digits = digits.slice(3);
    } else if (digits.length === 12 && digits.indexOf("91") === 0) {
      digits = digits.slice(2);
    } else if (digits.length === 11 && digits.indexOf("0") === 0) {
      digits = digits.slice(1);
    }
    return digits;
  }

  function canonicalizeItems(rawItems) {
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      return { ok: false, error: "Your cart is empty." };
    }
    if (rawItems.length > MAX_ITEM_ENTRIES) {
      return {
        ok: false,
        error: "An order cannot contain more than " + MAX_ITEM_ENTRIES + " item entries.",
      };
    }

    var merged = {};
    var sendItems = [];

    for (var i = 0; i < rawItems.length; i += 1) {
      var entry = rawItems[i];
      if (!isPlainObject(entry)) {
        return { ok: false, error: "Your cart contains an invalid item entry." };
      }

      var rawId =
        typeof entry.thali_id === "string"
          ? entry.thali_id
          : typeof entry.thaliId === "string"
            ? entry.thaliId
            : "";
      var thaliId = rawId.trim();
      if (!thaliId) {
        return { ok: false, error: "Your cart contains an invalid item." };
      }

      var qty = entry.quantity;
      if (
        typeof qty !== "number" ||
        !Number.isFinite(qty) ||
        !Number.isInteger(qty) ||
        qty < MIN_QTY ||
        qty > MAX_QTY
      ) {
        return {
          ok: false,
          error: "Each thali quantity must be a whole number between 1 and 25.",
        };
      }

      sendItems.push({ thali_id: thaliId, quantity: qty });
      merged[thaliId] = (merged[thaliId] || 0) + qty;
    }

    var sortedIds = Object.keys(merged).sort();
    var canonical = [];
    for (var j = 0; j < sortedIds.length; j += 1) {
      var id = sortedIds[j];
      if (merged[id] < MIN_QTY || merged[id] > MAX_QTY) {
        return {
          ok: false,
          error: "Total quantity for each thali must be between 1 and 25.",
        };
      }
      canonical.push({ thali_id: id, quantity: merged[id] });
    }

    return {
      ok: true,
      items: sendItems,
      canonicalItems: canonical,
    };
  }

  function buildPayloadDigest(input) {
    if (!isPlainObject(input)) return null;
    var name = typeof input.name === "string" ? input.name.trim() : "";
    var mobile = normalizeMobile(input.mobile);
    var orderType =
      typeof input.orderType === "string"
        ? input.orderType.trim().toLowerCase()
        : "";
    var address =
      orderType === "delivery"
        ? typeof input.address === "string"
          ? input.address.trim()
          : ""
        : null;
    var instructions =
      typeof input.instructions === "string" ? input.instructions.trim() : "";
    var paymentPreference =
      typeof input.paymentPreference === "string"
        ? input.paymentPreference.trim().toLowerCase()
        : "";

    var itemsRes = canonicalizeItems(input.items);
    if (!itemsRes.ok) return null;

    return JSON.stringify({
      v: 1,
      customer_name: name,
      customer_mobile: mobile,
      order_type: orderType,
      delivery_address: address,
      special_instructions: instructions,
      payment_preference: paymentPreference,
      items: itemsRes.canonicalItems,
    });
  }

  function buildOrderParams(input, idempotencyKey) {
    if (!isValidIdempotencyKey(idempotencyKey)) {
      return {
        ok: false,
        code: "invalid_key",
        error:
          "Could not prepare a secure order request in this browser. Please refresh and try again.",
      };
    }

    if (!isPlainObject(input)) {
      return {
        ok: false,
        code: "validation",
        error: "Please review your order details and try again.",
      };
    }

    var name = typeof input.name === "string" ? input.name.trim() : "";
    if (name.length < MIN_NAME_LENGTH || name.length > MAX_NAME_LENGTH) {
      return {
        ok: false,
        code: "validation",
        error: "Please enter a valid customer name (2–120 characters).",
      };
    }

    var mobile = normalizeMobile(input.mobile);
    if (!MOBILE_RE.test(mobile)) {
      return {
        ok: false,
        code: "validation",
        error: "Please enter a valid 10-digit Indian mobile number.",
      };
    }

    var orderType =
      typeof input.orderType === "string"
        ? input.orderType.trim().toLowerCase()
        : "";
    if (orderType !== "delivery" && orderType !== "pickup") {
      return {
        ok: false,
        code: "validation",
        error: "Please choose Delivery or Pickup.",
      };
    }

    var address = null;
    if (orderType === "delivery") {
      var trimmedAddr =
        typeof input.address === "string" ? input.address.trim() : "";
      if (trimmedAddr.length < MIN_ADDRESS_LENGTH) {
        return {
          ok: false,
          code: "validation",
          error: "Please enter your full delivery address (at least 10 characters).",
        };
      }
      if (trimmedAddr.length > MAX_ADDRESS_LENGTH) {
        return {
          ok: false,
          code: "validation",
          error: "Delivery address must be 500 characters or fewer.",
        };
      }
      address = trimmedAddr;
    }

    var instructions =
      typeof input.instructions === "string" ? input.instructions.trim() : "";
    if (instructions.length > MAX_INSTRUCTIONS_LENGTH) {
      return {
        ok: false,
        code: "validation",
        error: "Special instructions must be 500 characters or fewer.",
      };
    }

    var paymentPref =
      typeof input.paymentPreference === "string"
        ? input.paymentPreference.trim().toLowerCase()
        : "";
    if (paymentPref !== "upi" && paymentPref !== "cod") {
      return {
        ok: false,
        code: "validation",
        error: "Please select UPI or Cash on Delivery.",
      };
    }

    var itemsRes = canonicalizeItems(input.items);
    if (!itemsRes.ok) {
      return {
        ok: false,
        code: "invalid_cart",
        error: itemsRes.error,
      };
    }

    // Exact 8-argument signature — NO client prices, subtotals, fees, or totals.
    var params = {
      p_customer_name: name,
      p_customer_mobile: mobile,
      p_order_type: orderType,
      p_delivery_address: address,
      p_special_instructions: instructions,
      p_payment_preference: paymentPref,
      p_items: itemsRes.canonicalItems,
      p_idempotency_key: idempotencyKey.trim().toLowerCase(),
    };

    var digest = JSON.stringify({
      v: 1,
      customer_name: name,
      customer_mobile: mobile,
      order_type: orderType,
      delivery_address: address,
      special_instructions: instructions,
      payment_preference: paymentPref,
      items: itemsRes.canonicalItems,
    });

    return {
      ok: true,
      params: params,
      digest: digest,
    };
  }

  function mapRpcError(err) {
    var rawMessage = "";
    if (typeof err === "string") {
      rawMessage = err;
    } else if (err && typeof err.message === "string") {
      rawMessage = err.message;
    }
    var lower = rawMessage.toLowerCase();

    if (
      lower.indexOf("ordering is currently closed") !== -1 ||
      lower.indexOf("schedule conflict") !== -1
    ) {
      return {
        code: "closed",
        error:
          "Ordering is currently closed. Your cart is saved — please try again during active Lunch or Dinner hours.",
      };
    }

    if (lower.indexOf("sold out") !== -1) {
      return {
        code: "sold_out",
        error:
          "One or more items in your cart are currently sold out for this service. Please update your cart and try again.",
      };
    }

    if (lower.indexOf("does not have a price") !== -1) {
      return {
        code: "price_not_set",
        error:
          "One or more items in your cart do not have a price configured yet. Please update your cart and try again.",
      };
    }

    if (lower.indexOf("idempotency key conflict") !== -1) {
      return {
        code: "idempotency_conflict",
        error:
          "Your previous submission key was already used for a different order. Please review your order summary and submit again.",
      };
    }

    if (
      lower.indexOf("idempotency key") !== -1 ||
      lower.indexOf("invalid input syntax for type uuid") !== -1
    ) {
      return {
        code: "invalid_key",
        error:
          "Could not verify your order submission key. Your cart is safe — please refresh and try again.",
      };
    }

    if (
      lower.indexOf("valid customer name") !== -1 ||
      lower.indexOf("indian mobile") !== -1 ||
      lower.indexOf("order type must be") !== -1 ||
      lower.indexOf("delivery address") !== -1 ||
      lower.indexOf("special instructions") !== -1 ||
      lower.indexOf("payment preference") !== -1
    ) {
      return {
        code: "validation",
        error:
          "Please check your customer details (name, 10-digit mobile, address, and payment preference) and try again.",
      };
    }

    if (
      lower.indexOf("cart is empty") !== -1 ||
      lower.indexOf("more than 10 item") !== -1 ||
      lower.indexOf("invalid cart item") !== -1 ||
      lower.indexOf("quantity") !== -1 ||
      lower.indexOf("unknown thali item") !== -1
    ) {
      return {
        code: "invalid_cart",
        error:
          "Your cart could not be validated against the live menu. Please review your items and try again.",
      };
    }

    if (
      lower.indexOf("failed to fetch") !== -1 ||
      lower.indexOf("network") !== -1 ||
      lower.indexOf("timeout") !== -1 ||
      lower.indexOf("timed out") !== -1 ||
      lower.indexOf("abort") !== -1 ||
      lower.indexOf("load failed") !== -1
    ) {
      return {
        code: "network",
        error:
          "Could not reach the server to confirm your order. Your cart is preserved — please retry without changing your order.",
      };
    }

    return {
      code: "server_error",
      error:
        "Could not complete your order right now. Your cart is preserved — please try again.",
    };
  }

  function normalizeOrderConfirmation(data) {
    if (!isPlainObject(data)) {
      return {
        ok: false,
        code: "malformed_response",
        error:
          "Unexpected confirmation received from the server. Your cart is preserved — please retry safely before assuming the order failed.",
      };
    }

    var orderRef =
      typeof data.order_reference === "string"
        ? data.order_reference.trim()
        : "";
    var serviceId = data.service_id;
    var orderType = data.order_type;
    var paymentPref = data.payment_preference;
    var orderStatus =
      typeof data.order_status === "string" ? data.order_status.trim() : "";
    var paymentStatus =
      typeof data.payment_status === "string" ? data.payment_status.trim() : "";
    var placedAt =
      typeof data.placed_at === "string" ? data.placed_at.trim() : "";
    var timezone =
      typeof data.timezone === "string" ? data.timezone.trim() : "";

    var subtotal = Number(data.subtotal_inr);
    var deliveryCharge = Number(data.delivery_charge_inr);
    var total = Number(data.total_inr);

    if (
      !ORDER_REF_RE.test(orderRef) ||
      (serviceId !== "lunch" && serviceId !== "dinner") ||
      (orderType !== "delivery" && orderType !== "pickup") ||
      (paymentPref !== "upi" && paymentPref !== "cod") ||
      !orderStatus ||
      !paymentStatus ||
      !placedAt ||
      timezone !== "Asia/Kolkata" ||
      !Number.isFinite(subtotal) ||
      subtotal < 0 ||
      !Number.isFinite(deliveryCharge) ||
      deliveryCharge !== 0 ||
      !Number.isFinite(total) ||
      Math.abs(total - (subtotal + deliveryCharge)) > 0.001 ||
      !Array.isArray(data.items) ||
      data.items.length === 0
    ) {
      return {
        ok: false,
        code: "malformed_response",
        error:
          "Unexpected confirmation received from the server. Your cart is preserved — please retry safely.",
      };
    }

    var items = [];
    var totalQty = 0;
    for (var i = 0; i < data.items.length; i += 1) {
      var item = data.items[i];
      if (!isPlainObject(item)) {
        return {
          ok: false,
          code: "malformed_response",
          error:
            "Unexpected item data received from the server. Your cart is preserved — please retry safely.",
        };
      }
      var itemName =
        typeof item.thali_name_snapshot === "string"
          ? item.thali_name_snapshot.trim()
          : "";
      var category =
        typeof item.category_snapshot === "string"
          ? item.category_snapshot.trim()
          : "";
      var unitPrice = Number(item.unit_price_snapshot);
      var qty = Number(item.quantity);
      var lineTotal = Number(item.line_total_snapshot);

      if (
        !itemName ||
        !category ||
        !Number.isFinite(unitPrice) ||
        unitPrice < 0 ||
        !Number.isInteger(qty) ||
        qty < MIN_QTY ||
        qty > MAX_QTY ||
        !Number.isFinite(lineTotal) ||
        Math.abs(lineTotal - Math.round(unitPrice * qty * 100) / 100) > 0.001
      ) {
        return {
          ok: false,
          code: "malformed_response",
          error:
            "Unexpected item pricing received from the server. Your cart is preserved — please retry safely.",
        };
      }

      totalQty += qty;
      items.push({
        thaliId: typeof item.thali_id === "string" ? item.thali_id : null,
        name: itemName,
        category: category,
        unitPrice: unitPrice,
        quantity: qty,
        lineTotal: lineTotal,
        contents: Array.isArray(item.contents_snapshot)
          ? item.contents_snapshot.filter(function (c) {
              return typeof c === "string" && c.trim();
            })
          : [],
      });
    }

    // Intentionally excludes any customer mobile number or delivery address.
    return {
      ok: true,
      order: {
        orderReference: orderRef,
        serviceId: serviceId,
        serviceLabel:
          typeof data.service_label === "string" && data.service_label.trim()
            ? data.service_label.trim()
            : serviceId === "lunch"
              ? "Lunch"
              : "Dinner",
        orderStatus: orderStatus,
        paymentPreference: paymentPref,
        paymentStatus: paymentStatus,
        orderType: orderType,
        subtotal: subtotal,
        deliveryCharge: deliveryCharge,
        total: total,
        itemCount: totalQty,
        placedAt: placedAt,
        timezone: timezone,
        idempotentReplay: Boolean(data.idempotent_replay),
        lines: items,
      },
    };
  }

  async function placeOrder(input, idempotencyKey) {
    var built = buildOrderParams(input, idempotencyKey);
    if (!built.ok) {
      return {
        ok: false,
        code: built.code,
        error: built.error,
      };
    }

    var client = getClient();
    if (!client || typeof client.rpc !== "function") {
      return {
        ok: false,
        code: "unconfigured",
        error:
          "Ordering service is currently unavailable. Your cart is preserved — please try again later.",
      };
    }

    try {
      var res = await client.rpc("place_order", built.params);
      if (res && res.error) {
        var mapped = mapRpcError(res.error);
        return {
          ok: false,
          code: mapped.code,
          error: mapped.error,
        };
      }
      if (!res) {
        return {
          ok: false,
          code: "malformed_response",
          error:
            "No confirmation received from the server. Your cart is preserved — please retry safely.",
        };
      }
      return normalizeOrderConfirmation(res.data);
    } catch (err) {
      var mappedErr = mapRpcError(err);
      return {
        ok: false,
        code: mappedErr.code,
        error: mappedErr.error,
      };
    }
  }

  global.ChamparanOrderApi = {
    MAX_NAME_LENGTH: MAX_NAME_LENGTH,
    MIN_NAME_LENGTH: MIN_NAME_LENGTH,
    MIN_ADDRESS_LENGTH: MIN_ADDRESS_LENGTH,
    MAX_ADDRESS_LENGTH: MAX_ADDRESS_LENGTH,
    MAX_INSTRUCTIONS_LENGTH: MAX_INSTRUCTIONS_LENGTH,
    MAX_ITEM_ENTRIES: MAX_ITEM_ENTRIES,
    MIN_QTY: MIN_QTY,
    MAX_QTY: MAX_QTY,
    isValidIdempotencyKey: isValidIdempotencyKey,
    generateIdempotencyKey: generateIdempotencyKey,
    buildPayloadDigest: buildPayloadDigest,
    buildOrderParams: buildOrderParams,
    normalizeOrderConfirmation: normalizeOrderConfirmation,
    mapRpcError: mapRpcError,
    placeOrder: placeOrder,
  };
})(window);
