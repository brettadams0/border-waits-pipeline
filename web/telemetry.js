/* ba-telemetry v2 */
(function () {
  'use strict';

  var STORAGE_KEY = 'ba_telemetry_consent';
  var VALID_PROVIDERS = { none: 1, ga4: 1, posthog: 1, clarity: 1 };
  var SENSITIVE_PATH = /\/(leads\/(confirm|unsubscribe)|mcp-surface\/(interest|purchase|history)|games\/account|builder|library)(\/|$)/i;
  var SENSITIVE_PARAM = /(^|[?&#])(token|code|key|checkout|session|email|license|secret|auth)=/i;

  var config = null;
  var initialized = false;
  var providerLoaded = false;
  var consent = 'denied';

  function isPrivacyBlocked() {
    try {
      if (navigator.doNotTrack === '1' || navigator.doNotTrack === 'yes') return true;
      if (window.doNotTrack === '1' || window.doNotTrack === 'yes') return true;
      if (navigator.globalPrivacyControl === true) return true;
    } catch (e) {}
    return false;
  }

  function isSensitiveLocation() {
    try {
      var p = location.pathname || '';
      var q = (location.search || '') + (location.hash || '');
      return SENSITIVE_PATH.test(p) || SENSITIVE_PARAM.test(q);
    } catch (e) {
      return true;
    }
  }

  /** Whether this page has analytics to consent to: a provider with a key, off sensitive pages. */
  function hasProvider() {
    return !!config && config.provider !== 'none' && !!config.key && !isSensitiveLocation();
  }

  // Consent is saved for the provider it was given to ('granted:ga4'). A plain 'granted', which v1 could
  // save on a page with no provider, or consent to another provider doesn't count.
  function readConsent() {
    try {
      return window.localStorage.getItem(STORAGE_KEY) === 'granted:' + config.provider ? 'granted' : 'denied';
    } catch (e) {
      return 'denied';
    }
  }

  function writeConsent(choice) {
    try {
      window.localStorage.setItem(STORAGE_KEY, choice === 'granted' ? 'granted:' + config.provider : 'denied');
    } catch (e) {}
  }

  function canonicalLocation() {
    try {
      return location.origin + location.pathname;
    } catch (e) {
      return '';
    }
  }

  function sanitizeUrl(raw) {
    if (typeof raw !== 'string' || !raw) return '';
    try {
      var u = new URL(raw, location.href);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
      return u.origin + u.pathname;
    } catch (e) {
      return '';
    }
  }

  function cleanString(v, max) {
    if (typeof v !== 'string') return null;
    var s = v.trim();
    if (!s || s.length > (max || 120)) return null;
    return s;
  }

  function inSet(v, allowed) {
    return typeof v === 'string' && Object.prototype.hasOwnProperty.call(allowed, v) ? v : null;
  }

  function validateEvent(name, props) {
    var p = props && typeof props === 'object' ? props : {};
    var out = {};
    switch (name) {
      case 'section_view': {
        var sid = cleanString(p.section_id, 64);
        if (!sid) return null;
        out.section_id = sid;
        return out;
      }
      case 'section_dwell': {
        var dsid = cleanString(p.section_id, 64);
        var secs = typeof p.seconds === 'number' && isFinite(p.seconds) ? Math.round(p.seconds) : NaN;
        if (!dsid || !(secs >= 2)) return null;
        out.section_id = dsid;
        out.seconds = secs;
        return out;
      }
      case 'project_click': {
        var pname = cleanString(p.project_name, 64);
        var lurl = sanitizeUrl(p.link_url);
        if (!pname || !lurl) return null;
        out.project_name = pname;
        out.link_url = lurl;
        return out;
      }
      case 'resume_download':
        return out;
      case 'contact_click': {
        var method = inSet(p.method, { github: 1, linkedin: 1, email: 1 });
        if (!method) return null;
        out.method = method;
        return out;
      }
      case 'scroll_depth': {
        var pct = p.percent;
        if (pct !== 25 && pct !== 50 && pct !== 75 && pct !== 100) return null;
        out.percent = pct;
        return out;
      }
      case 'nav_click': {
        var target = cleanString(p.target_section, 64);
        var nav = cleanString(p.nav, 64);
        if (!target || !nav) return null;
        out.target_section = target;
        out.nav = nav;
        return out;
      }
      case 'job_more_open': {
        var item = cleanString(p.item, 64);
        if (!item) return null;
        out.item = item;
        return out;
      }
      case 'proof_open': {
        var pid = cleanString(p.project_id, 64);
        var dest = inSet(p.destination, { demo: 1, case: 1, source: 1 });
        var slot = inSet(p.slot, { hero: 1, specimen: 1, plate: 1, return: 1, next: 1 });
        if (!pid || !dest || !slot) return null;
        out.project_id = pid;
        out.destination = dest;
        out.slot = slot;
        return out;
      }
      case 'demo_start': {
        var spid = cleanString(p.project_id, 64);
        if (!spid) return null;
        out.project_id = spid;
        return out;
      }
      case 'demo_aha': {
        var apid = cleanString(p.project_id, 64);
        var result = inSet(p.result, {
          hour_read: 1,
          comparison: 1,
          changed_finding: 1,
          solved_route: 1,
          label_evidence: 1
        });
        if (!apid || !result) return null;
        out.project_id = apid;
        out.result = result;
        return out;
      }
      case 'offer_click': {
        if (p.project_id !== 'mcp-surface' || p.offer !== 'ci_history' || p.slot !== 'next') return null;
        out.project_id = 'mcp-surface';
        out.offer = 'ci_history';
        out.slot = 'next';
        return out;
      }
      case 'replay_copy': {
        if (p.project_id !== 'mazefinder') return null;
        out.project_id = 'mazefinder';
        return out;
      }
      default:
        return null;
    }
  }

  function isEnabled() {
    return hasProvider() && consent === 'granted' && !isPrivacyBlocked();
  }

  function expireCookie(name) {
    var parts = location.hostname.split('.');
    var domains = [''];
    for (var i = 0; i < parts.length; i++) {
      domains.push(parts.slice(i).join('.'));
      domains.push('.' + parts.slice(i).join('.'));
    }
    for (var d = 0; d < domains.length; d++) {
      var dom = domains[d] ? '; domain=' + domains[d] : '';
      document.cookie = name + '=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/' + dom + '; SameSite=Lax';
    }
  }

  function clearVendorState() {
    try {
      var cookies = document.cookie ? document.cookie.split(';') : [];
      for (var i = 0; i < cookies.length; i++) {
        var eq = cookies[i].indexOf('=');
        var cname = (eq > -1 ? cookies[i].slice(0, eq) : cookies[i]).trim();
        if (/^(_ga|_gid|_gat|ph_|_clck|_clsk|CLID|MUID)/i.test(cname)) expireCookie(cname);
      }
    } catch (e) {}
    var stores = [];
    try { stores.push(window.localStorage); } catch (e) {}
    try { stores.push(window.sessionStorage); } catch (e) {}
    for (var s = 0; s < stores.length; s++) {
      try {
        var st = stores[s];
        var toRemove = [];
        for (var k = 0; k < st.length; k++) {
          var key = st.key(k);
          if (key && key !== STORAGE_KEY && /^(ph_|posthog|clarity|_ga|gtag)/i.test(key)) toRemove.push(key);
        }
        for (var r = 0; r < toRemove.length; r++) st.removeItem(toRemove[r]);
      } catch (e) {}
    }
  }

  function loadGa4() {
    if (providerLoaded || !isEnabled()) return;
    providerLoaded = true;
    var canonical = canonicalLocation();
    window.dataLayer = window.dataLayer || [];
    window.gtag = function () { window.dataLayer.push(arguments); };
    window.gtag('consent', 'default', {
      ad_storage: 'denied',
      ad_user_data: 'denied',
      ad_personalization: 'denied',
      analytics_storage: 'granted'
    });
    window.gtag('set', 'allow_google_signals', false);
    window.gtag('set', 'allow_ad_personalization_signals', false);
    window.gtag('js', new Date());
    window.gtag('config', config.key, {
      send_page_view: false,
      page_location: canonical,
      page_referrer: '',
      allow_google_signals: false,
      allow_ad_personalization_signals: false
    });
    window.gtag('event', 'page_view', {
      page_id: config.page,
      page_location: canonical,
      page_referrer: ''
    });
    var sc = document.createElement('script');
    sc.async = true;
    sc.src = 'https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(config.key);
    document.head.appendChild(sc);
  }

  function loadPosthog() {
    if (providerLoaded || !isEnabled()) return;
    providerLoaded = true;
    var canonical = canonicalLocation();
    var host = config.host || 'https://us.i.posthog.com';
    var boot = function () {
      if (!window.posthog || typeof window.posthog.init !== 'function') return;
      window.posthog.init(config.key, {
        api_host: host,
        autocapture: false,
        capture_pageview: false,
        capture_pageleave: false,
        disable_session_recording: true,
        disable_surveys: true,
        enable_heatmaps: false,
        person_profiles: 'never',
        persistence: 'memory',
        sanitize_properties: function (props) {
          var clean = {};
          for (var k in props) {
            if (!Object.prototype.hasOwnProperty.call(props, k)) continue;
            if (/^(\$referrer|\$referring_domain|\$initial_referrer|\$geoip|utm_)/i.test(k)) continue;
            clean[k] = props[k];
          }
          clean.$current_url = canonical;
          return clean;
        }
      });
      window.posthog.capture('$pageview', { page_id: config.page, $current_url: canonical });
    };
    if (window.posthog && typeof window.posthog.init === 'function') {
      boot();
      return;
    }
    var sc = document.createElement('script');
    sc.async = true;
    sc.src = host.replace(/\/+$/, '') + '/static/array.js';
    sc.onload = boot;
    document.head.appendChild(sc);
  }

  function loadClarity() {
    if (providerLoaded || !isEnabled()) return;
    // Dormant adapter: homepage only, explicit key required, never on demos or forms.
    if (config.page !== 'home' && location.pathname !== '/') return;
    providerLoaded = true;
    window.clarity = window.clarity || function () { (window.clarity.q = window.clarity.q || []).push(arguments); };
    window.clarity('consentv2', { ad_Storage: 'denied', analytics_Storage: 'granted' });
    var sc = document.createElement('script');
    sc.async = true;
    sc.src = 'https://www.clarity.ms/tag/' + encodeURIComponent(config.key);
    document.head.appendChild(sc);
  }

  function maybeStartProvider() {
    if (!isEnabled() || providerLoaded) return;
    if (config.provider === 'ga4') loadGa4();
    else if (config.provider === 'posthog') loadPosthog();
    else if (config.provider === 'clarity') loadClarity();
  }

  // Inline display as well as hidden, because a page's button styles can override hidden.
  function show(el, visible) {
    if (!el) return;
    el.hidden = !visible;
    el.style.display = visible ? '' : 'none';
  }

  function syncUi() {
    var roots = document.querySelectorAll('[data-privacy-choices]');
    var available = hasProvider();
    var blocked = isPrivacyBlocked();
    var on = isEnabled();
    for (var i = 0; i < roots.length; i++) {
      var r = roots[i];
      var allow = r.querySelector('[data-consent-btn="granted"]');
      var decline = r.querySelector('[data-consent-btn="denied"]');
      var status = r.querySelector('[data-consent-status]');
      show(allow, available);
      show(decline, available);
      if (allow) {
        allow.disabled = blocked;
        allow.setAttribute('aria-pressed', on ? 'true' : 'false');
      }
      if (decline) {
        decline.setAttribute('aria-pressed', !on ? 'true' : 'false');
      }
      if (status) {
        status.textContent = !available
          ? 'No analytics are running on this page.'
          : blocked
            ? 'Analytics off (browser privacy signal active).'
            : on
              ? 'Analytics on for this site.'
              : 'Analytics off.';
      }
    }
  }

  function init(options) {
    if (initialized) return;
    if (!options || typeof options !== 'object') return;
    var provider = inSet(options.provider, VALID_PROVIDERS);
    var page = cleanString(options.page, 120);
    if (!provider || !page) return;
    var key = typeof options.key === 'string' ? options.key.trim() : '';
    var host = typeof options.host === 'string' ? options.host.trim() : '';
    config = { provider: provider, key: key, host: host, page: page };
    initialized = true;
    consent = readConsent();
    if (isEnabled()) maybeStartProvider();
    syncUi();
  }

  function setConsent(choice) {
    if (choice !== 'granted' && choice !== 'denied') return;
    if (!hasProvider()) return; // nothing to consent to, so nothing is stored
    var wasLoaded = providerLoaded;
    consent = choice;
    writeConsent(choice);
    if (choice === 'denied') {
      clearVendorState();
      syncUi();
      if (wasLoaded) {
        try { location.reload(); } catch (e) {}
      }
      return;
    }
    if (isEnabled()) maybeStartProvider();
    syncUi();
  }

  function track(event, properties) {
    if (!isEnabled()) return;
    var clean = validateEvent(event, properties);
    if (!clean) return;
    clean.page_id = config.page;
    try {
      if (config.provider === 'ga4' && typeof window.gtag === 'function') {
        window.gtag('event', event, clean);
      } else if (config.provider === 'posthog' && window.posthog && typeof window.posthog.capture === 'function') {
        window.posthog.capture(event, clean);
      } else if (config.provider === 'clarity' && typeof window.clarity === 'function') {
        window.clarity('event', event);
      }
    } catch (e) {}
  }

  function wireControls() {
    var roots = document.querySelectorAll('[data-privacy-choices]');
    for (var i = 0; i < roots.length; i++) {
      var allow = roots[i].querySelector('[data-consent-btn="granted"]');
      var decline = roots[i].querySelector('[data-consent-btn="denied"]');
      if (allow && !allow.dataset.baWired) {
        allow.dataset.baWired = '1';
        allow.addEventListener('click', function () { setConsent('granted'); });
      }
      if (decline && !decline.dataset.baWired) {
        decline.dataset.baWired = '1';
        decline.addEventListener('click', function () { setConsent('denied'); });
      }
    }
    syncUi();
  }

  function autoInitFromBody() {
    var el = document.body;
    if (!el || initialized) return;
    var page = el.getAttribute('data-ba-page');
    if (!page) return;
    var provider = el.getAttribute('data-ba-telemetry') || 'none';
    var key = el.getAttribute('data-ba-telemetry-key') || '';
    var host = el.getAttribute('data-ba-telemetry-host') || '';
    init({ provider: provider, key: key, host: host, page: page });
  }

  window.baTelemetry = Object.freeze({
    init: init,
    setConsent: setConsent,
    track: track,
    enabled: isEnabled
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      autoInitFromBody();
      wireControls();
    }, { once: true });
  } else {
    autoInitFromBody();
    wireControls();
  }
})();
