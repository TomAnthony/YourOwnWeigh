document.addEventListener("click", (event) => {
  const reveal = event.target.closest("[data-reveal-secret]");
  if (reveal) {
    const secret = document.getElementById(reveal.dataset.revealSecret);
    if (secret) {
      secret.hidden = false;
      reveal.hidden = true;
    }
    return;
  }
  const open = event.target.closest("[data-open-dialog]");
  if (open) {
    const dialog = document.getElementById(open.dataset.openDialog);
    if (dialog && !dialog.open) dialog.showModal();
    return;
  }
  const close = event.target.closest("[data-close-dialog]");
  if (close) {
    close.closest("dialog")?.close();
    return;
  }
  const move = event.target.closest("[data-move-screen]");
  if (move) {
    // Reorder a person's scale screens; checked boxes submit in list order.
    const row = move.closest("li");
    const up = move.dataset.moveScreen === "up";
    const other = up ? row.previousElementSibling : row.nextElementSibling;
    if (other && !other.classList.contains("screen-fixed")) {
      if (up) other.before(row);
      else other.after(row);
      move.focus();
    }
    return;
  }
  const tab = event.target.closest("[data-tab-target]");
  if (tab) {
    const group = tab.closest("[data-tab-group]");
    if (!group) return;
    const scope = group.closest("dialog") || group.parentElement;
    group.querySelectorAll("[data-tab-target]").forEach((button) => {
      button.setAttribute("aria-selected", String(button === tab));
    });
    scope.querySelectorAll("[data-tab-panel]").forEach((panel) => {
      panel.hidden = panel.id !== tab.dataset.tabTarget;
    });
  }
});

// Ticking a screen moves it to the end of the shown list, clearing it moves it
// to the extra screens, so the order can be set before saving.
document.addEventListener("change", (event) => {
  const box = event.target;
  const order = box.closest(".screen-order");
  if (!order || box.type !== "checkbox" || box.disabled) return;
  const shown = order.querySelector("ol.screen-list");
  const more = order.querySelector(".screen-more");
  const extra = more?.querySelector("ul.screen-list");
  if (!shown || !extra) return;
  (box.checked ? shown : extra).append(box.closest("li"));
  more.hidden = !extra.children.length;
  box.focus(); // Moving the row drops keyboard focus.
});

// Drag a shown screen by its handle; works with mouse, pen and touch.
document.addEventListener("pointerdown", (event) => {
  const handle = event.target.closest("[data-drag-screen]");
  const row = handle?.closest("li");
  const list = row?.closest("ol.screen-list");
  if (!list || event.button !== 0) return;
  event.preventDefault();
  // Listen on the document: moving the row in the DOM drops pointer capture.
  row.classList.add("screen-dragging");
  const moveTo = (y) => {
    for (const other of list.children) {
      if (other === row || other.classList.contains("screen-fixed")) continue;
      const box = other.getBoundingClientRect();
      if (y < box.top || y > box.bottom) continue;
      if (y < box.top + box.height / 2) other.before(row);
      else other.after(row);
      return;
    }
  };
  const drag = (move) => {
    if (move.pointerId !== event.pointerId) return;
    if (!move.buttons) return drop(move); // Released outside the page.
    moveTo(move.clientY);
  };
  const drop = (end) => {
    if (end.pointerId !== event.pointerId) return;
    row.classList.remove("screen-dragging");
    document.removeEventListener("pointermove", drag);
    document.removeEventListener("pointerup", drop);
    document.removeEventListener("pointercancel", drop);
  };
  document.addEventListener("pointermove", drag);
  document.addEventListener("pointerup", drop);
  document.addEventListener("pointercancel", drop);
});

document.addEventListener("submit", (event) => {
  const message = event.target.dataset.confirm;
  if (message && !window.confirm(message)) event.preventDefault();
});

document
  .querySelectorAll("dialog[data-auto-open]")
  .forEach((dialog) => dialog.showModal());

const browserTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
// A user's own zone is offered first as a duplicate. The disabled divider keeps
// the complete alphabetical IANA list easy to scan, including a saved old alias.
document.querySelectorAll("select[data-timezone-select]").forEach((select) => {
  const saved = select.dataset.selectedZone;
  const current = browserTimeZone || "UTC";
  const zones =
    typeof Intl.supportedValuesOf === "function"
      ? Intl.supportedValuesOf("timeZone")
      : [
          "UTC",
          "Europe/Berlin",
          "Europe/London",
          "America/New_York",
          "America/Los_Angeles",
          "Asia/Tokyo",
          "Australia/Sydney",
        ];
  const all = [
    ...new Set(["UTC", current, ...(saved ? [saved] : []), ...zones]),
  ].sort();
  select.replaceChildren(
    new Option(`${current.replaceAll("_", " ")} (Your Time Zone)`, current),
  );
  const divider = new Option("──────────", "");
  divider.disabled = true;
  select.add(divider);
  for (const zone of all)
    select.add(new Option(zone.replaceAll("_", " "), zone));
  select.value = saved || current;
});
if (browserTimeZone) {
  document.querySelectorAll("input[data-browser-timezone]").forEach((input) => {
    if (!input.value) input.value = browserTimeZone;
  });
}

// Reused setup/settings checkbox disclosure; no inline scripts are necessary.
document.querySelectorAll("[data-toggle]").forEach((toggle) => {
  const refresh = () => {
    const panel = document.getElementById(toggle.dataset.toggle);
    if (panel) panel.hidden = !toggle.checked;
  };
  toggle.addEventListener("change", refresh);
  refresh();
});

// Safari shows today's date in an empty date field, but the arrow keys only fill
// the part they change and the form then fails as "Invalid value". Start from
// the date on display instead, so every part is set. Other browsers show
// placeholders there and need no help.
if (navigator.vendor.startsWith("Apple"))
  document.addEventListener("keydown", (event) => {
    const input = event.target;
    if (
      !["ArrowUp", "ArrowDown"].includes(event.key) ||
      !(input instanceof HTMLInputElement) ||
      input.type !== "date" ||
      input.readOnly ||
      input.value ||
      input.validity.badInput
    )
      return;
    const now = new Date();
    input.value = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
      .map((part) => String(part).padStart(2, "0"))
      .join("-");
  });

// Metric pickers remain ordinary GET forms when JavaScript is unavailable.
document.addEventListener("change", (event) => {
  if (
    event.target instanceof HTMLSelectElement &&
    event.target.matches("[data-submit-on-change]")
  )
    event.target.form.requestSubmit();
});
