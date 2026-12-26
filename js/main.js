(function () {
  "use strict";

  const Store = window.ChamparanStore;

  // 1. Mobile navigation toggle
  const navToggle = document.querySelector(".nav-toggle");
  const siteNav = document.getElementById("site-nav");

  function setMenuOpen(isOpen) {
    if (!navToggle || !siteNav) return;
    navToggle.setAttribute("aria-expanded", String(isOpen));
    siteNav.classList.toggle("is-open", isOpen);
  }

  if (navToggle && siteNav) {
    navToggle.addEventListener("click", function () {
      const expanded = navToggle.getAttribute("aria-expanded") === "true";
      setMenuOpen(!expanded);
    });

    siteNav.addEventListener("click", function (event) {
      if (event.target.closest("a")) {
        setMenuOpen(false);
      }
    });

    document.addEventListener("keydown", function (event) {
      if (
        event.key === "Escape" &&
        navToggle.getAttribute("aria-expanded") === "true"
      ) {
        setMenuOpen(false);
        navToggle.focus();
      }
    });

    const desktopQuery = window.matchMedia("(min-width: 768px)");
    const handleResize = function (e) {
      if (e.matches) {
        setMenuOpen(false);
      }
    };
    if (desktopQuery.addEventListener) {
      desktopQuery.addEventListener("change", handleResize);
    }
  }

  // 2. Customer menu rendering driven by shared store + Asia/Kolkata schedule
  const statusBox = document.getElementById("service-status");
  const statusLabel = document.getElementById("service-status-label");
  const statusDetail = document.getElementById("service-status-detail");
  const thaliGrid = document.getElementById("thali-grid");
  const orderFeedback = document.getElementById("menu-order-feedback");

  function renderServiceStatus(status) {
    if (!statusBox || !statusLabel || !statusDetail) return;

    statusBox.classList.toggle("is-open", status.isOpen);

    if (status.isOpen) {
      statusLabel.textContent = status.activeLabel + " Ordering Open";
      statusDetail.textContent =
        "Accepting " +
        status.activeLabel.toLowerCase() +
        " orders from " +
        Store.formatTime12h(status.openTime) +
        " to " +
        Store.formatTime12h(status.closeTime) +
        " IST.";
      return;
    }

    statusLabel.textContent = "Ordering Currently Closed";

    if (status.reason === "schedule_conflict") {
      statusDetail.textContent =
        "Service timings are being updated. Ordering is temporarily unavailable.";
    } else if (status.reason === "not_configured") {
      statusDetail.textContent = "Service timings will be updated here soon.";
    } else if (status.nextWindow) {
      statusDetail.textContent =
        "Next service: " +
        status.nextWindow.label +
        " (" +
        Store.formatTime12h(status.nextWindow.openTime) +
        " – " +
        Store.formatTime12h(status.nextWindow.closeTime) +
        " IST).";
    } else if (status.reason === "manually_closed") {
      statusDetail.textContent = "Temporarily closed. Ordering is currently paused.";
    } else {
      statusDetail.textContent = "Orders are accepted only during active Lunch or Dinner hours (IST).";
    }
  }

  function showOrderFeedback(message) {
    if (!orderFeedback) return;
    orderFeedback.textContent = message;
    orderFeedback.hidden = false;
  }

  function buildThaliCard(thali, status) {
    const serviceAvailability = Store.getThaliAvailability(
      thali,
      status.activeService
    );
    const isSoldOut = serviceAvailability === "sold_out";

    const card = document.createElement("article");
    card.className = "thali-card";
    if (isSoldOut) {
      card.classList.add("is-sold-out");
    }
    card.setAttribute("data-category", thali.category);

    // Media frame
    const frame = document.createElement("div");
    frame.className = "photo-frame photo-frame-thali";

    if (thali.imageSrc) {
      const img = document.createElement("img");
      img.src = thali.imageSrc;
      img.alt = "Representative photograph of " + thali.name;
      img.loading = "lazy";
      frame.appendChild(img);
    } else {
      frame.setAttribute("role", "img");
      frame.setAttribute(
        "aria-label",
        "Representative photo placeholder for " + thali.name
      );

      const placeholder = document.createElement("div");
      placeholder.className = "photo-placeholder photo-placeholder-compact";

      const label = document.createElement("p");
      label.className = "placeholder-label";
      label.textContent = "Representative photo";

      const titleSm = document.createElement("p");
      titleSm.className = "placeholder-title-sm";
      titleSm.textContent = thali.name;

      const meta = document.createElement("p");
      meta.className = "placeholder-meta";
      const code = document.createElement("code");
      code.textContent = thali.imagePlaceholderPath;
      meta.appendChild(code);

      placeholder.append(label, titleSm, meta);
      frame.appendChild(placeholder);
    }

    // Body
    const body = document.createElement("div");
    body.className = "thali-body";

    const header = document.createElement("div");
    header.className = "thali-header";

    const title = document.createElement("h3");
    title.className = "thali-title";

    const dot = document.createElement("span");
    dot.className = "cat-dot cat-dot-" + thali.category;
    dot.setAttribute("aria-hidden", "true");

    const nameSpan = document.createElement("span");
    nameSpan.textContent = thali.name;

    title.append(dot, nameSpan);

    const availability = document.createElement("span");
    if (!status.isOpen) {
      availability.className = "availability-pill";
      availability.textContent = "Closed";
    } else if (isSoldOut) {
      availability.className = "availability-pill is-unavailable";
      availability.textContent = "Sold Out";
    } else {
      availability.className = "availability-pill is-available";
      availability.textContent = "Available";
    }

    header.append(title, availability);
    body.appendChild(header);

    if (thali.description) {
      const desc = document.createElement("p");
      desc.className = "thali-desc";
      desc.textContent = thali.description;
      body.appendChild(desc);
    }

    const contentInfo = Store.getThaliDisplayContents(
      thali,
      status.activeService
    );

    if (contentInfo.mode === "lunch" || contentInfo.mode === "dinner") {
      const tag = document.createElement("p");
      tag.className = "thali-service-tag";
      tag.textContent =
        contentInfo.mode === "lunch" ? "Lunch contents" : "Dinner contents";
      body.appendChild(tag);
    }

    if (contentInfo.items.length > 0) {
      const list = document.createElement("ul");
      list.className = "thali-contents";
      contentInfo.items.forEach(function (itemText) {
        const li = document.createElement("li");
        li.textContent = itemText;
        list.appendChild(li);
      });
      body.appendChild(list);
    } else if (contentInfo.mode === "service_specific_closed") {
      const emptyNote = document.createElement("p");
      emptyNote.className = "thali-desc";
      emptyNote.textContent =
        "Contents change between Lunch and Dinner and are displayed when ordering is open.";
      body.appendChild(emptyNote);
    } else {
      const emptyNote = document.createElement("p");
      emptyNote.className = "thali-desc";
      emptyNote.textContent = "Menu items will be updated by the kitchen.";
      body.appendChild(emptyNote);
    }

    // Footer: single shared price + order button state
    const footer = document.createElement("div");
    footer.className = "thali-footer";

    const price = document.createElement("span");
    const formattedPrice = Store.formatPriceINR(thali.price);
    if (formattedPrice) {
      price.className = "thali-price";
      price.textContent = formattedPrice;
    } else {
      price.className = "thali-price is-unset";
      price.textContent = "Price to be updated";
    }

    const orderBtn = document.createElement("button");
    orderBtn.type = "button";
    orderBtn.className = "btn-order";

    if (isSoldOut) {
      orderBtn.disabled = true;
      orderBtn.textContent = "Sold Out";
    } else if (!status.isOpen) {
      orderBtn.disabled = true;
      orderBtn.textContent = "Ordering Closed";
    } else {
      orderBtn.textContent = "Order " + thali.name;
      orderBtn.addEventListener("click", function () {
        showOrderFeedback(
          status.activeLabel +
            " ordering is active for " +
            thali.name +
            ". Online order submission is not connected to a backend yet — please use the contact details below once published."
        );
      });
    }

    footer.append(price, orderBtn);
    body.appendChild(footer);
    card.append(frame, body);

    return card;
  }

  function renderCustomerMenu() {
    if (!Store || !thaliGrid) return;
    const state = Store.loadState();
    const status = Store.getServiceStatus(state.schedule, new Date());

    renderServiceStatus(status);
    thaliGrid.textContent = "";

    state.thalis.forEach(function (thali) {
      thaliGrid.appendChild(buildThaliCard(thali, status));
    });

    if (!status.isOpen && orderFeedback) {
      orderFeedback.hidden = true;
      orderFeedback.textContent = "";
    }
  }

  renderCustomerMenu();

  // Re-check active service window every 30 seconds so closing boundaries take effect automatically
  window.setInterval(renderCustomerMenu, 30000);

  // Sync live across tabs in the same browser when owner publishes changes in owner.html
  window.addEventListener("storage", function (event) {
    if (Store && event.key === Store.STORAGE_KEY) {
      renderCustomerMenu();
    }
  });

  // 3. Gentle highlight on the Order Now note when arriving from Order Now links
  const orderTriggers = document.querySelectorAll("[data-order-trigger]");
  const orderNote = document.getElementById("order-note");
  let highlightTimer = null;

  if (orderNote && orderTriggers.length > 0) {
    orderTriggers.forEach(function (trigger) {
      trigger.addEventListener("click", function () {
        if (highlightTimer) {
          window.clearTimeout(highlightTimer);
        }
        orderNote.classList.remove("is-highlighted");
        void orderNote.offsetWidth;
        orderNote.classList.add("is-highlighted");
        highlightTimer = window.setTimeout(function () {
          orderNote.classList.remove("is-highlighted");
        }, 2400);
      });
    });
  }
})();
