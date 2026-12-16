// ==UserScript==
// @name         Slack mobile layout
// @namespace    local.slack.mobile
// @version      0.1.0
// @description  Make Slack's desktop web client usable on a narrow touchscreen.
// @match        https://app.slack.com/client/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(() => {
  'use strict';

  // Desktop-site mode can report a desktop user agent, so use screen size.
  if (Math.min(screen.width, screen.height) > 700) return;

  let pane = 'sidebar';
  let hadSecondary = false;
  let bar;

  function viewport() {
    let meta = document.querySelector('meta[name="viewport"]');
    if (!meta) {
      meta = document.createElement('meta');
      meta.name = 'viewport';
      document.head.append(meta);
    }
    if (meta.content !== 'width=device-width, initial-scale=1') {
      meta.content = 'width=device-width, initial-scale=1';
    }
  }

  function show(next) {
    pane = next;
    document.documentElement.dataset.slackMobilePane = pane;
    if (bar) {
      for (const button of bar.querySelectorAll('button')) {
        button.setAttribute('aria-pressed', String(button.dataset.pane === pane));
      }
    }
  }

  function update() {
    if (!document.head || !document.body) return;
    viewport();
    if (!document.getElementById('slack-mobile-style')) {
      const style = document.createElement('style');
      style.id = 'slack-mobile-style';
      style.textContent = `
        html { --slack-mobile-bar: calc(52px + env(safe-area-inset-bottom, 0px)); }
        .p-client_workspace_wrapper { grid-template-columns: 56px minmax(0, 1fr) !important; padding-bottom: var(--slack-mobile-bar) !important; }
        .p-client_workspace, .p-client_workspace__layout, .p-client_workspace__tabpanel { min-width: 0 !important; min-height: 0 !important; }
        .p-client_workspace__tabpanel { display: grid !important; grid-template-columns: minmax(0, 1fr) !important; }
        .p-client_workspace__tabpanel > * { min-width: 0; }
        .p-view_contents--sidebar, .p-view_contents--primary, .p-view_contents--secondary { grid-column: 1 !important; grid-row: 1 !important; width: 100% !important; min-width: 0 !important; }
        html[data-slack-mobile-pane="sidebar"] .p-view_contents--primary,
        html[data-slack-mobile-pane="sidebar"] .p-view_contents--secondary,
        html[data-slack-mobile-pane="primary"] .p-view_contents--sidebar,
        html[data-slack-mobile-pane="primary"] .p-view_contents--secondary,
        html[data-slack-mobile-pane="secondary"] .p-view_contents--sidebar,
        html[data-slack-mobile-pane="secondary"] .p-view_contents--primary { visibility: hidden !important; pointer-events: none !important; }
        html:not([data-slack-mobile-pane="sidebar"]) .p-client_workspace_wrapper { grid-template-columns: 0 minmax(0, 1fr) !important; }
        html:not([data-slack-mobile-pane="sidebar"]) .p-tab_rail { visibility: hidden !important; overflow: hidden !important; }
        .p-resizer { visibility: hidden !important; pointer-events: none !important; }
        #slack-mobile-bar { position: fixed; z-index: 2147483646; bottom: 0; left: 0; right: 0; height: var(--slack-mobile-bar); box-sizing: border-box; padding: 4px 8px env(safe-area-inset-bottom, 0px); display: flex; gap: 6px; background: #fff; border-top: 1px solid #ddd; }
        #slack-mobile-bar button { flex: 1; min-width: 0; border: 0; border-radius: 8px; background: transparent; color: #333; font: 600 14px system-ui, sans-serif; }
        #slack-mobile-bar button[aria-pressed="true"] { color: #611f69; background: #f1e8f3; }
        #slack-mobile-bar button:disabled { opacity: .4; }
      `;
      document.head.append(style);
    }
    if (!bar || !bar.isConnected) {
      bar = document.createElement('nav');
      bar.id = 'slack-mobile-bar';
      bar.setAttribute('aria-label', 'Mobile navigation');
      for (const [name, label] of [['sidebar', 'Browse'], ['primary', 'Messages'], ['secondary', 'Thread']]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.pane = name;
        button.textContent = label;
        button.addEventListener('click', () => {
          // At narrow widths Slack may unmount the conversation while a
          // thread is open. Close the thread to bring the conversation back.
          if (name === 'primary' && !document.querySelector('.p-view_contents--primary')) {
            document.querySelector('.p-view_contents--secondary button[aria-label="Close"]')?.click();
          }
          show(name);
        });
        bar.append(button);
      }
      document.body.append(bar);
      show(pane);
    }
    const secondary = !!document.querySelector('.p-view_contents--secondary');
    bar.querySelector('[data-pane="secondary"]').disabled = !secondary;
    if (secondary && !hadSecondary) show('secondary');
    if (!secondary && hadSecondary && pane === 'secondary') show('primary');
    hadSecondary = secondary;
  }

  // Selecting a conversation should take the user to it; section headers stay open.
  document.addEventListener('click', event => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const sidebar = target.closest('.p-view_contents--sidebar');
    if (sidebar && (target.closest('[role="treeitem"][aria-level="2"]') || target.closest('a[href*="/client/"]'))) {
      show('primary');
    }
    if (target.closest('.p-tab_rail [role="tab"]')) show('sidebar');
  }, true);

  const observer = new MutationObserver(() => update());
  observer.observe(document, { childList: true, subtree: true });
  update();
})();
