import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const readRepoFile = (relPath) =>
  fs.readFileSync(path.join(ROOT, relPath), 'utf8');

const indexHtml = readRepoFile('index.html');
const adminHtml = readRepoFile('admin.html');
const mapHtml = readRepoFile('google-maps-embed.html');
const appJs = readRepoFile('appwebsite.js');
const adminJs = readRepoFile('adminwebsite.js');
const rulesText = readRepoFile('firestore.rules');
const storageRulesText = readRepoFile('storage.rules');
const swJs = readRepoFile('sw.js');
const committedCss = readRepoFile('styles.css');
const vercelJson = JSON.parse(readRepoFile('vercel.json'));
const functionsJs = readRepoFile('functions/index.js');

/**
 * Extracts a top-level function declaration from source text by brace matching.
 */
function extractFunctionSource(source, fnName) {
  const signatureRe = new RegExp(`(?:async\\s+)?function\\s+${fnName}\\s*\\(`);
  const match = signatureRe.exec(source);
  assert.ok(match, `Could not find function ${fnName}`);
  const startIdx = match.index;
  const openBraceIdx = source.indexOf('{', startIdx);
  let depth = 0;
  for (let i = openBraceIdx; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(startIdx, i + 1);
      }
    }
  }
  throw new Error(`Unclosed function body for ${fnName}`);
}

/**
 * Loads pure helper functions from appwebsite.js inside an isolated VM context
 * with controllable cart / appliedCoupon state and optional DOM element mocks.
 */
function loadAppLogic(initialState = {}) {
  const fnNames = [
    'escapeHTML',
    'getSafeUrl',
    'getSafeImageUrl',
    'getFriendlyAuthError',
    'getCartSubtotal',
    'getDiscountAmount',
    'getCartTotal',
    'isCouponExpired',
    'getStatusLabel',
    'getProgressPercentage',
    'renderMyCoupons',
    'fromFirestoreRestValue',
    'parseFirestoreRestDoc',
    'getOrderTimestampMs',
    'buildCategoryMenuSections',
    'filterMenuItemsByQuery',
    'buildMenuImageUrl',
  ];
  const snippets = fnNames.map((n) => extractFunctionSource(appJs, n)).join('\n\n');
  const elements = initialState.elements || {};
  const context = {
    cart: initialState.cart || [],
    appliedCoupon: initialState.appliedCoupon ?? null,
    $: (id) => elements[id] || null,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
  };
  vm.createContext(context);
  vm.runInContext(snippets, context);
  return context;
}

function loadAdminHelpers() {
  const fnNames = [
    'formatDate',
    'parseLocalEndOfDay',
    'isValidBannerLink',
    'isStorageUrl',
    'getSafeImageUrl',
    'mergeBannerFiles',
    'removeBannerFileAt',
    'getTargetBannerImageBudget',
    'estimateBannerPayloadBytes',
    'getFriendlyBannerError',
    'escapeHTML',
  ];
  const snippets = fnNames.map((n) => extractFunctionSource(adminJs, n)).join('\n\n');
  const context = {
    MAX_BANNER_FILES: 5,
    MAX_BANNER_BYTES: 5 * 1024 * 1024,
    MAX_BANNER_DOC_IMAGE_BYTES: 780 * 1024,
    MAX_SINGLE_BANNER_IMAGE_BYTES: 260 * 1024,
    ALLOWED_IMAGE_TYPES: new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']),
    Date,
    Number,
    String,
    Array,
    Set,
    Math,
    JSON,
    TextEncoder,
  };
  vm.createContext(context);
  vm.runInContext(snippets, context);
  return context;
}

/**
 * Verifies exact case-sensitive file existence on disk (even on Windows).
 */
function existsCaseSensitive(rootDir, relPosixPath) {
  const segments = relPosixPath.replace(/^\/+/, '').split('/').filter(Boolean);
  if (segments.length === 0) {
    return fs.existsSync(path.join(rootDir, 'index.html'));
  }
  let current = rootDir;
  for (const seg of segments) {
    if (!fs.existsSync(current)) return false;
    const entries = fs.readdirSync(current);
    if (!entries.includes(seg)) return false;
    current = path.join(current, seg);
  }
  return fs.statSync(current).isFile();
}

// =====================================================================
// 1. Unit & Core Calculation Tests
// =====================================================================

test('US-2 | TC-006: Cart subtotal, percentage discount rounding, and total calculate accurately', () => {
  const ctx = loadAppLogic({
    cart: [
      { id: '1', name: 'Zinger Burger', price: 455, qty: 2 },
      { id: '2', name: 'Mint Margarita', price: 180, qty: 1 },
    ],
    appliedCoupon: { code: 'SAVE15', discountPercent: 15 },
  });

  assert.equal(ctx.getCartSubtotal(), 1090);
  assert.equal(ctx.getDiscountAmount(), 164);
  assert.equal(ctx.getCartTotal(), 926);
});

test('US-2 | TC-007: Cart total equals subtotal when no coupon is applied and handles empty cart', () => {
  const emptyCtx = loadAppLogic({ cart: [], appliedCoupon: null });
  assert.equal(emptyCtx.getCartSubtotal(), 0);
  assert.equal(emptyCtx.getDiscountAmount(), 0);
  assert.equal(emptyCtx.getCartTotal(), 0);

  const fullDiscountCtx = loadAppLogic({
    cart: [{ id: '1', name: 'Sajji', price: 1200, qty: 1 }],
    appliedCoupon: { code: 'FREE100', discountPercent: 100 },
  });
  assert.equal(fullDiscountCtx.getCartTotal(), 0);
});

test('US-4 | TC-014: isCouponExpired handles null, Firestore-like .toDate(), past and future ISO dates', () => {
  const ctx = loadAppLogic();
  assert.equal(ctx.isCouponExpired({}), false);
  assert.equal(
    ctx.isCouponExpired({
      expiresAt: { toDate: () => new Date(Date.now() - 60_000) },
    }),
    true
  );
  assert.equal(
    ctx.isCouponExpired({
      expiresAt: { toDate: () => new Date(Date.now() + 60_000) },
    }),
    false
  );
});

test('US-5 | TC-019: getProgressPercentage computes accurate delivery and takeaway step percentages', () => {
  const ctx = loadAppLogic();
  assert.equal(ctx.getProgressPercentage('PENDING', 'DELIVERY'), 20);
  assert.equal(ctx.getProgressPercentage('PREPARING', 'DELIVERY'), 60);
  assert.equal(ctx.getProgressPercentage('OUT_FOR_DELIVERY', 'DELIVERY'), 80);
  assert.equal(ctx.getProgressPercentage('COMPLETED', 'DELIVERY'), 100);

  assert.equal(ctx.getProgressPercentage('PENDING', 'TAKEAWAY'), 25);
  assert.equal(ctx.getProgressPercentage('COMPLETED', 'TAKEAWAY'), 100);
  assert.equal(ctx.getProgressPercentage('UNKNOWN_STATUS', 'DELIVERY'), 0);
});

test('US-9 | TC-026: adminwebsite.js formatDate handles null, invalid strings, and Firestore timestamps', () => {
  const { formatDate } = loadAdminHelpers();
  assert.equal(formatDate(null), 'Date unavailable');
  assert.equal(formatDate('not-a-date'), 'Date unavailable');
  const sample = new Date('2026-11-25T10:00:00Z');
  assert.equal(formatDate({ toDate: () => sample }), sample.toLocaleString());
});

test('US-7 | TC-021: escapeHTML encodes &, <, >, ", and single quotes', () => {
  const ctx = loadAppLogic();
  assert.equal(
    ctx.escapeHTML(`<img src="x" onerror='alert(1)'> &`),
    '&lt;img src=&quot;x&quot; onerror=&#039;alert(1)&#039;&gt; &amp;'
  );
});

test('US-1 | TC-001: index.html includes local styles.css and module script appwebsite.js', () => {
  assert.equal(/<link\s+rel="stylesheet"\s+href="styles\.css">/.test(indexHtml), true);
  assert.equal(/<script[\s\S]*?src="appwebsite\.js"[\s\S]*?>/.test(indexHtml), true);
  assert.equal(/cdn\.tailwindcss\.com/.test(indexHtml), false);
});

// =====================================================================
// 2. CSS & Build Integrity (US-8)
// =====================================================================

test('US-8 | TC-027 [BUG-007]: Committed styles.css matches fresh Tailwind CSS build for all HTML & JS files', () => {
  const tmpOut = path.join(os.tmpdir(), `hb-qa-tailwind-${Date.now()}.css`);
  try {
    const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    execFileSync(npxCmd, ['tailwindcss', '-i', './src/tailwind.css', '-o', tmpOut, '--minify'], {
      cwd: ROOT,
      stdio: 'pipe',
      shell: process.platform === 'win32',
    });
    const rebuiltCss = fs.readFileSync(tmpOut, 'utf8');
    const requiredSelectors = [
      '.pt-20{',
      '.bottom-3{',
      '.ring-white',
      '.flex-none{',
      '.via-amber-500',
      '.to-orange-600',
      '.min-h-\\[160px\\]',
      '.md\\:opacity-0',
      '.group-hover\\:opacity-100',
    ];
    const missingFromCommitted = requiredSelectors.filter(
      (sel) => rebuiltCss.includes(sel) && !committedCss.includes(sel)
    );
    assert.deepEqual(missingFromCommitted, []);
    assert.equal(committedCss.length, rebuiltCss.length);
  } finally {
    fs.rmSync(tmpOut, { force: true });
  }
});

test('US-8 | TC-028 [BUG-017 / BUG-021]: index.html contains no malformed Tailwind classes', () => {
  assert.equal(/rounde\s+d-\[1\.5rem\]/.test(indexHtml), false);
  assert.equal(/\bbackdrop-blur-xs\b/.test(indexHtml), false);
  assert.equal(indexHtml.includes('rounded-[1.5rem]'), true);
});

test('US-8 | TC-029 [BUG-021 / AUD-008]: admin.html and google-maps-embed.html use local styles.css without Tailwind Play CDN', () => {
  assert.equal(/cdn\.tailwindcss\.com/.test(adminHtml), false);
  assert.equal(/cdn\.tailwindcss\.com/.test(mapHtml), false);
  assert.equal(adminHtml.includes('href="styles.css"'), true);
  assert.equal(mapHtml.includes('href="styles.css"'), true);
});

// =====================================================================
// 3. Service Worker Case Sensitivity & Offline Assets (US-8)
// =====================================================================

test('US-8 | TC-030 [BUG-008]: Every local asset in sw.js ASSETS and offline fallback exists with exact filename casing', () => {
  const assetsMatch = swJs.match(/const\s+ASSETS\s*=\s*\[([\s\S]*?)\]/);
  assert.ok(assetsMatch, 'ASSETS array not found in sw.js');
  const entries = [...assetsMatch[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]);
  const fallbackMatch = swJs.match(/caches\.match\(\s*['"]([^'"]+)['"]\s*\)/);
  if (fallbackMatch) entries.push(fallbackMatch[1]);

  const missingLocalAssets = entries
    .filter((entry) => !/^https?:\/\//i.test(entry))
    .filter((entry) => !existsCaseSensitive(ROOT, entry));

  assert.deepEqual(missingLocalAssets, []);
});

// =====================================================================
// 4. Firestore & Storage Security Rules Contracts (US-7)
// =====================================================================

test('US-7 | TC-022 [BUG-001 / AUD-001]: isStaff() requires active explicit POS role/flag and /users/{userId} blocks self-escalation', () => {
  assert.equal(
    /function\s+isStaff\(\)\s*\{[\s\S]*?staffProfile\(\)\.get\('role',\s*null\)\s*in\s*\['OWNER',\s*'MANAGER',\s*'CASHIER',\s*'WAITER'\]/.test(
      rulesText
    ),
    true,
    'isStaff() must verify active explicit POS role or isStaff flag'
  );
  assert.equal(
    /match\s+\/users\/\{userId\}[\s\S]*?!request\.resource\.data\.keys\(\)\.hasAny\(\['role',\s*'isStaff',\s*'active',\s*'permissions'\]\)/.test(
      rulesText
    ),
    true,
    '/users/{userId} create must reject role/isStaff/active/permissions'
  );
  assert.equal(
    /match\s+\/users\/\{userId\}[\s\S]*?!request\.resource\.data\.diff\(resource\.data\)\.affectedKeys\(\)\.hasAny\(\['role',\s*'isStaff',\s*'active',\s*'permissions'\]\)/.test(
      rulesText
    ),
    true,
    '/users/{userId} update must reject role/isStaff/active/permissions'
  );
});

test('US-7 | TC-023 [BUG-002 / AUD-002]: onlineOrders read rule removes || true and locks reads to owner or staff', () => {
  const onlineOrdersBlock = rulesText.match(/match\s+\/onlineOrders\/\{orderId\}[\s\S]*?\n\s{8}\}/)?.[0] || '';
  assert.equal(/\|\|\s*true\b/.test(onlineOrdersBlock), false);
  assert.equal(
    /allow\s+get,\s*list:\s*if\s+isSignedIn\(\)\s*&&\s*\(resource\.data\.customerUid\s*==\s*request\.auth\.uid\s*\|\|\s*isStaff\(\)\)/.test(
      onlineOrdersBlock
    ),
    true
  );
});

test('US-7 | TC-024 [BUG-003 / AUD-003]: coupons rules block client minting and enforce one-way redemption', () => {
  const couponsBlock = rulesText.match(/match\s+\/coupons\/\{couponId\}[\s\S]*?\n\s{8}\}/)?.[0] || '';
  assert.equal(/allow\s+create:\s*if\s+isAdmin\(\);/.test(couponsBlock), true);
  assert.equal(/request\.resource\.data\.type\s*==\s*"loyalty"/.test(couponsBlock), false);
  assert.equal(/request\.resource\.data\.active\s*==\s*false\s*&&\s*request\.resource\.data\.used\s*==\s*true/.test(couponsBlock), true);
});

test('US-7 | TC-025 [BUG-004 & BUG-005]: firestore.rules defines banners rules and matches ADMIN_EMAILS in adminwebsite.js', () => {
  assert.equal(/match\s+\/banners\/\{bannerId\}[\s\S]*?allow\s+read:\s*if\s+true;[\s\S]*?allow\s+write:\s*if\s+isAdmin\(\);/.test(rulesText), true);

  const jsAdminList = [...(adminJs.match(/ADMIN_EMAILS\s*=\s*\[([\s\S]*?)\]/)?.[1].matchAll(/"([^"]+)"/g) || [])].map(
    (m) => m[1]
  );
  const rulesAdminList = [...(rulesText.match(/function\s+isAdmin\(\)[\s\S]*?\{([\s\S]*?)\n\s{8}\}/)?.[1].matchAll(/"([^"]+@[^"]+)"/g) || [])].map(
    (m) => m[1]
  );
  assert.deepEqual(rulesAdminList.sort(), jsAdminList.sort());
});

test('US-7 | TC-033 [AUD-004]: usernameDirectory blocks collection listing to prevent staff enumeration', () => {
  const dirBlock = rulesText.match(/match\s+\/usernameDirectory\/\{usernameLower\}[\s\S]*?\n\s{8}\}/)?.[0] || '';
  assert.equal(/allow\s+get:\s*if\s+true;/.test(dirBlock), true);
  assert.equal(/allow\s+list:\s*if\s+false;/.test(dirBlock), true);
  assert.equal(/allow\s+read:\s*if\s+true;/.test(dirBlock), false);
});

test('US-7 | TC-034 [AUD-002 / AUD-003]: onlineOrders validates PENDING, delivery minimum, and math; orderTracking is non-PII get-only', () => {
  const onlineOrdersBlock = rulesText.match(/match\s+\/onlineOrders\/\{orderId\}[\s\S]*?\n\s{8}\}/)?.[0] || '';
  assert.equal(onlineOrdersBlock.includes("request.resource.data.status == 'PENDING'"), true);
  assert.equal(onlineOrdersBlock.includes("request.resource.data.subtotal >= 500"), true);
  assert.equal(onlineOrdersBlock.includes("request.resource.data.total == request.resource.data.subtotal - request.resource.data.discountAmount"), true);

  const trackingBlock = rulesText.match(/match\s+\/orderTracking\/\{orderId\}[\s\S]*?\n\s{8}\}/)?.[0] || '';
  assert.equal(/allow\s+get:\s*if\s+true;/.test(trackingBlock), true);
  assert.equal(/allow\s+list:\s*if\s+false;/.test(trackingBlock), true);
  assert.equal(trackingBlock.includes("['orderId', 'status', 'orderType', 'total', 'createdAt']"), true);
});

// =====================================================================
// 5. XSS & Event Handler Safety (US-7 / US-4 / US-9)
// =====================================================================

test('US-4 | TC-015 [BUG-010]: Inline onclick calls removed and window.showToast exported', () => {
  for (const src of [indexHtml, appJs]) {
    assert.equal(/\bonclick="/.test(src), false, 'Found legacy inline onclick="..." attribute');
  }
  assert.equal(/window\.showToast\s*=\s*showToast/.test(appJs), true);
});

test('US-9 | TC-031 [BUG-006 / AUD-005]: adminwebsite.js escapes all Firestore-sourced fields in loadCoupons & loadBanners', () => {
  const loadCouponsFn = extractFunctionSource(adminJs, 'loadCoupons');
  assert.equal(loadCouponsFn.includes('escapeHTML(docSnap.id)'), true);
  assert.equal(loadCouponsFn.includes('escapeHTML(data.code || docSnap.id)'), true);
  assert.equal(loadCouponsFn.includes('escapeHTML(data.type || "promo")'), true);

  const loadBannersFn = extractFunctionSource(adminJs, 'loadBanners');
  assert.equal(loadBannersFn.includes('escapeHTML(docSnap.id)'), true);
  assert.equal(loadBannersFn.includes('escapeHTML(data.title || "Banner")'), true);
  assert.equal(loadBannersFn.includes('escapeHTML(data.type || "promo")'), true);
});

test('US-7 | TC-021b [BUG-006]: appwebsite.js uses data-* event delegation instead of inline onclick ID interpolation', () => {
  assert.equal(/onclick="(?:addToCart|changeCartQty|removeFromCart|repeatOrder|navigator\.clipboard\.writeText)\('\$\{/.test(appJs), false);
  assert.equal(appJs.includes('event.target.closest("[data-action]")'), true);
});

// =====================================================================
// 6. Client-Side Functional, Security & Accessibility Invariants
// =====================================================================

test('US-2 / US-3 | TC-009 [BUG-013]: initMenu, repeatOrder, and placeOrder synchronize cart badge, localStorage, and card controls', () => {
  const initMenuFn = extractFunctionSource(appJs, 'initMenu');
  assert.equal(initMenuFn.includes('updateCartCount('), true);

  const repeatOrderFn = extractFunctionSource(appJs, 'repeatOrder');
  assert.equal(repeatOrderFn.includes('saveCart('), true);
  assert.equal(repeatOrderFn.includes('renderCardControls('), true);
  assert.equal(repeatOrderFn.includes('closePastOrdersModal('), true);

  const placeOrderFn = extractFunctionSource(appJs, 'placeOrder');
  assert.equal(placeOrderFn.includes('renderCardControls('), true);
  assert.equal(placeOrderFn.includes('currentOrderType === "DELIVERY"'), true);
});

test('US-4 | TC-016 [BUG-011]: #myCouponsBtn has a single click binding', () => {
  const directBindings = appJs.match(/\$\("myCouponsBtn"\)\?\.addEventListener\(\s*"click"\s*,\s*loadMyCoupons\s*\)/g) || [];
  const delegatedBindings = appJs.match(/closest\(\s*"#myCouponsBtn"\s*\)\)\s*loadMyCoupons\(\)/g) || [];
  assert.equal(directBindings.length, 1);
  assert.equal(delegatedBindings.length, 0);
});

test('US-5 | TC-018 [BUG-012]: trackOrderModal supports Escape/backdrop/Enter and pastOrdersModal unsubscribes listener on all closes', () => {
  assert.equal(/\$\("trackOrderModal"\)[\s\S]{0,160}\]\.forEach/.test(appJs), true);
  const escIdx = appJs.indexOf('// ===== Escape closes modal =====');
  const escSection = appJs.slice(escIdx, escIdx + 1400);
  assert.equal(escSection.includes('closeTrackOrderModal()'), true);
  assert.equal(escSection.includes('closePastOrdersModal()'), true);
  assert.equal(escSection.includes('closeItemDetailModal()'), true);
  assert.equal(escSection.includes('closeModal($("legalModal"))'), true);
  assert.equal(/\$\("orderIdInput"\)\?\.addEventListener\(\s*"keydown"/.test(appJs), true);
});

test('US-1 | TC-004 [BUG-009 / AUD-009]: Banner slides render safe clickable links and avoid defunct via.placeholder.com', () => {
  const renderBannerFn = extractFunctionSource(appJs, 'renderBannerCarousel');
  assert.equal(renderBannerFn.includes('via.placeholder.com'), false);
  assert.equal(renderBannerFn.includes('getSafeUrl('), true);
  assert.equal(renderBannerFn.includes('<a href='), true);

  const { getSafeUrl } = loadAppLogic();
  assert.equal(getSafeUrl('https://hungrybirds.pk/promo'), 'https://hungrybirds.pk/promo');
  assert.equal(getSafeUrl('/menu'), '/menu');
  assert.equal(getSafeUrl('javascript:alert(1)'), '');
  assert.equal(getSafeUrl('data:text/html,<script>alert(1)</script>'), '');
});

test('US-6 | TC-020 [BUG-015 & BUG-016 / AUD-017]: Modals start hidden with dialog ARIA and sit above mobile bottom nav and AI FAB', () => {
  for (const modalId of ['authModal', 'cartModal', 'pastOrdersModal', 'myCouponsModal', 'trackOrderModal', 'itemDetailModal', 'orderConfirmationModal', 'legalModal']) {
    const tag = indexHtml.match(new RegExp(`<div\\s+id="${modalId}"[\\s\\S]*?>`))?.[0] || '';
    const classes = (tag.match(/class="([^"]*)"/)?.[1] || '').split(/\s+/);
    assert.equal(classes.includes('hidden'), true, `#${modalId} missing hidden`);
    assert.equal(tag.includes('role="dialog"'), true, `#${modalId} missing role="dialog"`);
    assert.equal(tag.includes('aria-modal="true"'), true, `#${modalId} missing aria-modal="true"`);
  }

  const modalZ = Number(indexHtml.match(/id="cartModal"[\s\S]{0,200}z-\[(\d+)\]/)?.[1] || 0);
  const fabZ = Number(indexHtml.match(/id="aiChatFab"[\s\S]{0,200}\bz-(\d+)\b/)?.[1] || 0);
  const bottomNavZ = Number(indexHtml.match(/id="bottomNav"[\s\S]{0,200}\bz-(\d+)\b/)?.[1] || 0);
  assert.equal(fabZ > 0 && fabZ < modalZ, true, `AI FAB z-${fabZ} must sit below modal z-[${modalZ}]`);
  assert.equal(bottomNavZ > 0 && bottomNavZ < modalZ, true, `Bottom nav z-${bottomNavZ} must sit below modal z-[${modalZ}]`);

  assert.equal(/<iframe[\s\S]*?title="[^"]+"/.test(indexHtml), true);
  assert.equal(/<iframe[\s\S]*?title="[^"]+"/.test(mapHtml), true);
});

test('US-5 | TC-019b [BUG-018]: getStatusLabel("COMPLETED") distinguishes Takeaway from Delivery', () => {
  const ctx = loadAppLogic();
  assert.equal(ctx.getStatusLabel('COMPLETED', 'DELIVERY'), 'Delivered');
  assert.equal(ctx.getStatusLabel('COMPLETED', 'TAKEAWAY'), 'Ready for Pickup');
});

test('US-4 | TC-017 [BUG-020]: renderMyCoupons shows 10 / 10 orders and "Coupon earned!" at multiples of 10', () => {
  const mockContent = { innerHTML: '' };
  const ctx = loadAppLogic({ elements: { myCouponsContent: mockContent } });
  ctx.renderMyCoupons(10, [], []);
  assert.equal(mockContent.innerHTML.includes('10 / 10 orders'), true);
  assert.equal(mockContent.innerHTML.includes('Coupon earned!'), true);
  assert.equal(mockContent.innerHTML.includes('10 more to go'), false);

  ctx.renderMyCoupons(3, [], []);
  assert.equal(mockContent.innerHTML.includes('3 / 10 orders'), true);
  assert.equal(mockContent.innerHTML.includes('7 more to go'), true);
});

test('US-9 | TC-032 [BUG-019]: Admin coupon expiry parses YYYY-MM-DD as local end-of-day (23:59:59.999)', () => {
  assert.equal(/expiresAt:\s*parseLocalEndOfDay\(expiryRaw\)/.test(adminJs), true);
  const { parseLocalEndOfDay } = loadAdminHelpers();
  const d = parseLocalEndOfDay('2026-11-25');
  assert.equal(d.getFullYear(), 2026);
  assert.equal(d.getMonth(), 10);
  assert.equal(d.getDate(), 25);
  assert.equal(d.getHours(), 23);
  assert.equal(d.getMinutes(), 59);
  assert.equal(d.getSeconds(), 59);
});

// =====================================================================
// 7. Additional Audit Hardening Verification Tests
// =====================================================================

test('US-8 | TC-035 [AUD-006 / AUD-016 / AUD-018]: Required config/rules/function files exist, output.css removed, node_modules untracked', () => {
  for (const f of ['storage.rules', 'firestore.indexes.json', 'firebase.json', 'functions/index.js', '.gitignore', '.env.example', 'firebase-config.js']) {
    assert.equal(fs.existsSync(path.join(ROOT, f)), true, `Missing ${f}`);
  }
  assert.equal(fs.existsSync(path.join(ROOT, 'output.css')), false, 'Dead output.css still exists');
  const trackedNodeModules = execFileSync('git', ['-C', ROOT, 'ls-files', 'node_modules'], { encoding: 'utf8' }).trim();
  assert.equal(trackedNodeModules, '', 'node_modules should not be tracked in git');
});

test('US-7 | TC-036 [AUD-008]: vercel.json sets HTTP security headers and CDN stylesheets carry SRI', () => {
  const headerRules = vercelJson.headers?.[0]?.headers || [];
  const headerNames = new Set(headerRules.map((h) => h.key));
  for (const required of ['Content-Security-Policy', 'Strict-Transport-Security', 'X-Content-Type-Options', 'X-Frame-Options', 'Referrer-Policy', 'Permissions-Policy']) {
    assert.equal(headerNames.has(required), true, `Missing header ${required} in vercel.json`);
  }
  for (const html of [indexHtml, adminHtml]) {
    assert.equal(/font-awesome[\s\S]{0,200}integrity="sha384-/.test(html), true, 'Font Awesome link missing SRI integrity');
    assert.equal(/font-awesome[\s\S]{0,200}crossorigin="anonymous"/.test(html), true, 'Font Awesome link missing crossorigin');
  }
});

test('US-9 | TC-037 [AUD-009]: Banner uploads enforce size/count/type limits, safe link scheme, and Storage cleanup on delete', () => {
  assert.equal(adminJs.includes('MAX_BANNER_FILES = 5'), true);
  assert.equal(adminJs.includes('MAX_BANNER_BYTES = 5 * 1024 * 1024'), true);
  assert.equal(adminJs.includes('deleteObject(ref(storage, url))'), true);
  assert.equal(storageRulesText.includes('request.resource.size < 5 * 1024 * 1024'), true);

  const { isValidBannerLink } = loadAdminHelpers();
  assert.equal(isValidBannerLink(''), true);
  assert.equal(isValidBannerLink('https://hungrybirds.pk'), true);
  assert.equal(isValidBannerLink('/menu'), true);
  assert.equal(isValidBannerLink('javascript:alert(1)'), false);
});

test('US-7 | TC-038 [AUD-011 / BUG-014]: Sign-out clears caches, coupons, tables, and live Firestore listeners', () => {
  assert.equal(/else\s*\{[\s\S]*?removeCoupon\(\);[\s\S]*?pastOrdersListener\(\);[\s\S]*?activeOrderListener\(\);/.test(appJs), true);
  assert.equal(/if\s*\(!user\)\s*\{[\s\S]*?cleanupNewOrderListener\(\);[\s\S]*?clearAdminTables\(\);/.test(adminJs), true);
});

test('US-3 / US-8 | TC-039 [AUD-014 / AUD-015 / AUD-022]: JS modules parse cleanly, Cloud Functions secure loyalty & tracking, and Takeaway drops address', () => {
  execFileSync(
    process.execPath,
    [
      '--experimental-vm-modules',
      '-e',
      "import('node:vm').then(async({SourceTextModule,Script})=>{const fs=await import('node:fs');for(const f of ['firebase-config.js','appwebsite.js','adminwebsite.js','ai-assistant.js']){new SourceTextModule(fs.readFileSync(f,'utf8'));}for(const s of ['sw-register.js','sw.js','api/chat.js','api/_lib/gemini-assistant.js','api/menu-image.js','api/_lib/menu-image.js']){new Script(fs.readFileSync(s,'utf8'));}})",
    ],
    { cwd: ROOT, stdio: 'pipe' }
  );

  assert.equal(functionsJs.includes('crypto.randomBytes'), true);
  assert.equal(functionsJs.includes('exports.onOrderCreated'), true);
  assert.equal(functionsJs.includes('exports.onOrderUpdated'), true);
  assert.equal(functionsJs.includes('exports.createVerifiedOrder'), true);
  assert.equal(appJs.includes('Attempting to create order with data'), false);

  const { getFriendlyAuthError } = loadAppLogic();
  assert.equal(
    getFriendlyAuthError({ code: 'auth/invalid-custom-token' }),
    'Login session could not be verified. Please request a new code.'
  );
  assert.equal(getFriendlyAuthError({ message: 'Firebase: internal secret stack' }), 'Authentication failed. Please try again.');
});

test('US-7 | TC-040: firestore.rules preserves all 16 POS collections, uppercase RBAC roles, and setting_ownerPinHash guard', () => {
  for (const helper of ['isStaffActive()', 'isManagerOrOwner()', 'isCashierOrAbove()']) {
    assert.equal(rulesText.includes(helper), true, `Missing POS helper ${helper}`);
  }
  for (const role of ['OWNER', 'MANAGER', 'CASHIER', 'WAITER']) {
    assert.equal(rulesText.includes(`'${role}'`), true, `Missing POS role ${role}`);
  }
  const posCollections = [
    'suppliers',
    'stockIn',
    'supplierPayments',
    'supplierLedger',
    'expenses',
    'deliveries',
    'staff',
    'attendance',
    'leaves',
    'salaryPayments',
    'advancePayments',
    'auditLogs',
    'heldOrders',
    'tableOrders',
    'recipes',
    'customers',
  ];
  for (const col of posCollections) {
    assert.equal(new RegExp(`match\\s+\\/${col}\\/\\{`).test(rulesText), true, `Missing POS collection rule /${col}`);
  }
  assert.equal(rulesText.includes("orderId == 'setting_ownerPinHash' ? isAdmin() : isStaff()"), true);
});

test('US-8 | TC-041: sw-register.js heals legacy pre-v19 caches before module boot, sw.js v19 skips cross-origin & /api/ requests, and vercel.json omits conflicting outputDirectory', () => {
  const swRegisterJs = readRepoFile('sw-register.js');
  assert.equal(swRegisterJs.includes('hungrybirds-cache-v19'), true);
  assert.equal(swRegisterJs.includes('caches.delete'), true);
  assert.equal(swRegisterJs.includes('reg.unregister()'), true);
  assert.equal(swRegisterJs.includes('updateViaCache: "none"'), true);

  const swRegIdx = indexHtml.indexOf('src="sw-register.js"');
  const appModIdx = indexHtml.indexOf('src="appwebsite.js"');
  assert.equal(swRegIdx !== -1 && swRegIdx < appModIdx, true, 'sw-register.js must load before appwebsite.js in index.html');

  assert.equal(swJs.includes("CACHE_NAME = 'hungrybirds-cache-v19'"), true);
  assert.equal(swJs.includes('url.origin !== self.location.origin'), true);
  assert.equal(swJs.includes("url.pathname.startsWith('/api/')"), true);
  assert.equal(swJs.includes("cache: 'no-cache'"), true);

  assert.equal(vercelJson.outputDirectory, undefined, 'vercel.json must not set outputDirectory "." alongside /api serverless functions');

  const headerSources = (vercelJson.headers || []).map((h) => h.source);
  assert.equal(headerSources.some((s) => s.includes('(sw|sw-register)')), false, 'vercel.json should use literal SW route paths rather than regex alternation');
  for (const literalPath of ['/api/chat', '/api/auth/send-code', '/api/auth/verify-code', '/ai-assistant.js', '/sw.js', '/sw-register.js', '/appwebsite.js', '/adminwebsite.js', '/index.html', '/admin.html', '/']) {
    const rule = (vercelJson.headers || []).find((h) => h.source === literalPath);
    assert.ok(rule, `Missing explicit Cache-Control header rule for ${literalPath} in vercel.json`);
    assert.equal(
      rule.headers.some((h) => h.key === 'Cache-Control' && /no-cache|no-store/.test(h.value)),
      true,
      `Missing no-cache/no-store Cache-Control value on ${literalPath}`
    );
  }
});

test('US-1 / US-8 | TC-042: Storefront fetches live menu, banners, and AI config server-first via HTTPS REST (no-store) before offline cache fallback', () => {
  assert.equal(appJs.includes('experimentalAutoDetectLongPolling: true'), true);
  assert.equal(appJs.includes('persistentLocalCache'), true);
  assert.equal(adminJs.includes('experimentalAutoDetectLongPolling: true'), true);
  assert.equal(appJs.includes('cache: "no-store"'), true);
  assert.equal(appJs.includes('fetchCollectionViaRest("menu"'), true);
  assert.equal(appJs.includes('getDocsFromServer'), true);
  assert.equal(appJs.includes('getDocsFromCache'), true);
  assert.equal(appJs.includes('fetchDocViaRest("aiConfig", "knowledge")'), true);

  const { parseFirestoreRestDoc } = loadAppLogic();
  const parsed = parseFirestoreRestDoc({
    name: 'projects/hungry-birds-3e16f/databases/(default)/documents/menu/item_zinger',
    fields: {
      name: { stringValue: 'Zinger Burger' },
      price: { integerValue: '450' },
      rating: { doubleValue: 4.8 },
      active: { booleanValue: true },
      notes: { nullValue: null },
      tags: { arrayValue: { values: [{ stringValue: 'spicy' }, { stringValue: 'popular' }] } },
      meta: { mapValue: { fields: { kcal: { integerValue: '620' } } } },
      recipeRef: { referenceValue: 'projects/hungry-birds-3e16f/databases/(default)/documents/recipes/rec_42' },
    },
  });

  assert.equal(parsed.id, 'item_zinger');
  assert.equal(parsed.data.name, 'Zinger Burger');
  assert.equal(parsed.data.price, 450);
  assert.equal(parsed.data.rating, 4.8);
  assert.equal(parsed.data.active, true);
  assert.equal(parsed.data.notes, null);
  assert.deepEqual(Array.from(parsed.data.tags), ['spicy', 'popular']);
  assert.equal(parsed.data.meta.kcal, 620);
  assert.equal(parsed.data.recipeRef.id, 'rec_42');
});

test('US-5 | TC-043: Customer website Firestore queries avoid undeployed composite indexes and sort order timestamps synchronously client-side', () => {
  assert.equal(appJs.includes('orderBy('), false, 'appwebsite.js should sort customer query results client-side without orderBy()');
  assert.equal(/async\s+function\s+getOrderTimestampMs/.test(appJs), false, 'getOrderTimestampMs must be synchronous so numeric subtraction in Array.sort works');
  const customerUidFilterMatches = appJs.match(/collection\(db,\s*["']onlineOrders["']\),\s*where\(["']customerUid["'],\s*["']==["'],\s*(?:currentUser\.)?uid\)/g) || [];
  assert.equal(customerUidFilterMatches.length, 3, 'Expected all 3 customer onlineOrders queries (past orders, auto-track, coupons) to filter by customerUid without orderBy/limit');

  const { getOrderTimestampMs } = loadAppLogic();
  assert.equal(typeof getOrderTimestampMs({ seconds: 1700000000 }), 'number');
  assert.equal(getOrderTimestampMs({ toMillis: () => 1700000000000 }), 1700000000000);
  assert.equal(getOrderTimestampMs({ seconds: 1700000000 }), 1700000000000);
  assert.equal(getOrderTimestampMs('2026-11-25T10:00:00.000Z'), Date.parse('2026-11-25T10:00:00.000Z'));
  assert.equal(getOrderTimestampMs(null), 0);
  assert.equal(getOrderTimestampMs('not-a-date'), 0);
});

// =====================================================================
// 8. Gemini AI Customer Assistant Tests (US-AI-1 .. US-AI-7)
// =====================================================================

function createMockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) {
      this.headers[k] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    writeHead(code, hdrs = {}) {
      this.statusCode = code;
      Object.assign(this.headers, hdrs);
    },
    end(str) {
      this.body = str ? JSON.parse(str) : null;
    },
  };
  return res;
}

test('US-AI-5 / US-AI-7 | TC-044: /api/chat validates method, origin, payload size/schema, strips PII/images, and returns 503 fallback when key missing', async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const { createChatHandler } = require('../api/chat.js');
  const { validateAndSanitizeInput } = require('../api/_lib/gemini-assistant.js');

  const envExample = readRepoFile('.env.example');
  assert.equal(envExample.includes('GEMINI_API_KEY='), true);
  assert.equal(envExample.includes('GEMINI_MODEL='), true);
  const apiChatHeader = (vercelJson.headers || []).find((h) => h.source === '/api/chat');
  assert.equal(apiChatHeader?.headers?.some((h) => h.key === 'Cache-Control' && h.value === 'no-store'), true);

  // Method check (405)
  const handlerNoKey = createChatHandler({ env: {} });
  const getRes = createMockRes();
  await handlerNoKey({ method: 'GET', headers: { host: 'hungrybirds.pk' } }, getRes);
  assert.equal(getRes.statusCode, 405);
  assert.equal(getRes.headers['Cache-Control'], 'no-store');

  // Cross-origin check (403)
  const corsRes = createMockRes();
  await handlerNoKey(
    {
      method: 'POST',
      headers: { host: 'hungrybirds.pk', origin: 'https://evil.example' },
      body: { message: 'hello', menu: [{ id: '1', name: 'Zinger', price: 450 }] },
    },
    corsRes
  );
  assert.equal(corsRes.statusCode, 403);

  // Invalid body check (400)
  const badRes = createMockRes();
  await handlerNoKey(
    {
      method: 'POST',
      headers: { host: 'hungrybirds.pk', origin: 'https://hungrybirds.pk' },
      body: { message: '   ', menu: [] },
    },
    badRes
  );
  assert.equal(badRes.statusCode, 400);
  assert.equal(badRes.body.fallback, false);

  // Missing API key -> 503 with fallback: true
  const noKeyRes = createMockRes();
  await handlerNoKey(
    {
      method: 'POST',
      headers: { host: 'hungrybirds.pk', origin: 'https://hungrybirds.pk' },
      body: {
        message: 'Meal under 1000',
        menu: [{ id: 'item_1', name: 'Zinger', price: 450, category: 'Burgers', img: 'data:image/jpeg;base64,ABC' }],
      },
    },
    noKeyRes
  );
  assert.equal(noKeyRes.statusCode, 503);
  assert.equal(noKeyRes.body.error, 'AI_NOT_CONFIGURED');
  assert.equal(noKeyRes.body.fallback, true);

  // PII and base64 image stripping
  const sanitized = validateAndSanitizeInput({
    message: 'Suggest food',
    email: 'secret@example.com',
    phone: '03001234567',
    address: 'House 5',
    customerUid: 'uid_secret',
    orderId: 'ord_99',
    menu: [
      { id: 'm1', name: 'Zinger', price: 450, category: 'Fast Food', img: 'data:image/jpeg;base64,SECRET' },
      { id: 'm2', name: 'data:image/png;base64,XYZ', price: 100, category: 'Bad' },
    ],
    cart: { items: [{ id: 'm1', name: 'Zinger', price: 450, qty: 1 }], subtotal: 450, phone: '03001234567' },
    orderType: 'DELIVERY',
  });
  assert.equal(sanitized.ok, true);
  const serialized = JSON.stringify(sanitized.value);
  for (const forbidden of ['secret@example.com', '03001234567', 'House 5', 'uid_secret', 'ord_99', 'data:image']) {
    assert.equal(serialized.includes(forbidden), false, `Sanitized payload leaked ${forbidden}`);
  }
  assert.equal(sanitized.value.menu.length, 1);
});

test('US-AI-5 / US-AI-6 | TC-045: /api/chat calls Gemini with x-goog-api-key header, filters hallucinated IDs, handles 404 model failover, and enforces rate limits', async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const { createChatHandler } = require('../api/chat.js');
  const { createRateLimiter } = require('../api/_lib/gemini-assistant.js');

  const fetchCalls = [];
  const fakeFetch = async (url, init) => {
    fetchCalls.push({ url, init });
    if (fetchCalls.length === 1) {
      return { ok: false, status: 404, async json() { return {}; } };
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      reply: 'Try our Zinger Burger!',
                      recommendedItemIds: ['item_1', 'hallucinated_id', 'item_1'],
                      actions: ['OPEN_CART', 'INVALID_ACTION'],
                    }),
                  },
                ],
              },
            },
          ],
        };
      },
    };
  };

  const limiter = createRateLimiter({ minuteLimit: 2, hourLimit: 10 });
  const handler = createChatHandler({
    fetchImpl: fakeFetch,
    env: { GEMINI_API_KEY: 'test-secret-key', GEMINI_MODEL: 'custom-flash-model' },
    rateLimiter: limiter,
    loadKnowledgeImpl: async () => null,
  });

  // Requests without Origin AND without Referer must be rejected (403 FORBIDDEN_ORIGIN)
  const noOriginRes = createMockRes();
  await handler(
    {
      method: 'POST',
      headers: { host: 'hungrybirds.pk', 'x-real-ip': '203.0.113.10' },
      body: { message: 'Best burger?', menu: [{ id: 'item_1', name: 'Zinger Burger', price: 450 }] },
    },
    noOriginRes
  );
  assert.equal(noOriginRes.statusCode, 403);

  const okRes = createMockRes();
  await handler(
    {
      method: 'POST',
      headers: { host: 'localhost:4173', origin: 'http://127.0.0.1:4173', 'x-real-ip': '203.0.113.10' },
      body: {
        message: 'Best burger?',
        menu: [{ id: 'item_1', name: 'Zinger Burger', price: 450, category: 'Burgers' }],
      },
    },
    okRes
  );

  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.body.source, 'gemini');
  assert.equal(okRes.body.model, 'gemini-flash-lite-latest');
  assert.deepEqual(okRes.body.recommendedItemIds, ['item_1']);
  assert.deepEqual(okRes.body.actions, ['OPEN_CART']);
  const sentBody = JSON.parse(fetchCalls[0].init.body);
  assert.ok(sentBody.generationConfig.maxOutputTokens >= 1024);

  const { parseAndValidateModelOutput } = require('../api/_lib/gemini-assistant.js');
  const plainRecovery = parseAndValidateModelOutput(
    { candidates: [{ content: { parts: [{ text: 'Try our Zinger Burger for Rs. 450!' }] } }] },
    new Set(['item_1'])
  );
  assert.equal(plainRecovery.ok, true);
  assert.equal(plainRecovery.data.reply, 'Try our Zinger Burger for Rs. 450!');
  assert.equal(fetchCalls.length, 2);
  assert.equal(fetchCalls[0].url.includes('custom-flash-model'), true);
  assert.equal(fetchCalls[0].url.includes('test-secret-key'), false, 'API key must NOT appear in URL');
  assert.equal(fetchCalls[0].init.headers['x-goog-api-key'], 'test-secret-key');

  // Second request within minuteLimit=2 succeeds; third is rate limited (429 + fallback: true)
  const okRes2 = createMockRes();
  await handler(
    {
      method: 'POST',
      headers: { host: 'hungrybirds.pk', origin: 'https://hungrybirds.pk', 'x-real-ip': '203.0.113.10' },
      body: { message: 'Second ask', menu: [{ id: 'item_1', name: 'Zinger Burger', price: 450 }] },
    },
    okRes2
  );
  assert.equal(okRes2.statusCode, 200);

  const limitedRes = createMockRes();
  await handler(
    {
      method: 'POST',
      headers: { host: 'hungrybirds.pk', origin: 'https://hungrybirds.pk', 'x-real-ip': '203.0.113.10' },
      body: { message: 'Third ask', menu: [{ id: 'item_1', name: 'Zinger Burger', price: 450 }] },
    },
    limitedRes
  );
  assert.equal(limitedRes.statusCode, 429);
  assert.equal(limitedRes.body.fallback, true);
  assert.ok(Number(limitedRes.headers['Retry-After']) >= 1);
});

function loadAiLogic() {
  const aiSource = readRepoFile('ai-assistant.js').replace(/\bexport\s+(?=(?:async\s+)?function\b|const\b)/g, '');
  const context = { Date, Math, Number, String, Boolean, Array, Object, Map, Set, RegExp, JSON };
  vm.createContext(context);
  vm.runInContext(aiSource, context);
  return context;
}

test('US-AI-2 / US-AI-4 / US-AI-6 | TC-046: Zero-quota local FAQ router answers deterministic FAQs in <100ms without calling /api/chat and escalates unknown policies to WhatsApp', () => {
  const { tryLocalFaqAnswer, escapeAiHtml } = loadAiLogic();

  const track = tryLocalFaqAnswer('Track my order please', { cart: [], orderType: 'DELIVERY' });
  assert.equal(track?.source, 'local');
  assert.deepEqual(Array.from(track?.actions || []), ['TRACK_ORDER']);

  const deliv = tryLocalFaqAnswer('Delivery info?', {
    cart: [{ id: '1', name: 'Fries', price: 300, qty: 1 }],
    orderType: 'DELIVERY',
  });
  assert.equal(deliv?.source, 'local');
  assert.equal(deliv?.reply.includes('500'), true);
  assert.equal(deliv?.reply.includes('200 away'), true);

  const hours = tryLocalFaqAnswer('What are your opening hours and halal allergens?', {});
  assert.equal(hours?.source, 'local');
  assert.deepEqual(Array.from(hours?.actions || []), ['WHATSAPP']);
  assert.equal(hours?.reply.includes('0325-7867774'), true);
  assert.equal(hours?.reply.includes('0325-7861114'), true);

  const phone = tryLocalFaqAnswer('What is your phone number?', {});
  assert.equal(phone?.source, 'local');
  assert.deepEqual(Array.from(phone?.actions || []), ['WHATSAPP']);
  assert.equal(phone?.reply.includes('0325-7867774'), true);
  assert.equal(phone?.reply.includes('0325-7861114'), true);

  assert.equal(indexHtml.includes('href="tel:03257867774"'), true);
  assert.equal(indexHtml.includes('href="tel:03257861114"'), true);
  assert.equal(indexHtml.includes('https://wa.me/923257867774'), true);

  const loyalty = tryLocalFaqAnswer('How does the 10 orders loyalty coupon work?', {});
  assert.equal(loyalty?.source, 'local');
  assert.equal(loyalty?.reply.includes('10%'), true);

  assert.equal(tryLocalFaqAnswer('bhai 1000 mein 2 burgers suggest karo', {}), null);
  assert.equal(tryLocalFaqAnswer('Best burgers?', {}), null);
  assert.equal(escapeAiHtml('<img src=x onerror="alert(1)">'), '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');

  const greet = tryLocalFaqAnswer('Hi', {
    categories: [{ id: 'ALL', name: 'All' }, { id: 'c1', name: 'Fast Food' }, { id: 'c2', name: 'Karrahi' }],
  });
  assert.equal(greet?.source, 'local');
  assert.equal(greet?.reply.includes('Fast Food, Karrahi'), true);
  assert.deepEqual(Array.from(greet?.recommendedItemIds || []), []);

  const menuOverview = tryLocalFaqAnswer('What do you have on the menu?', {
    categories: [{ id: 'ALL', name: 'All' }, { id: 'c1', name: 'Fast Food' }, { id: 'c2', name: 'Karrahi' }],
    menuItems: [{ price: 150 }, { price: 1100 }],
  });
  assert.equal(menuOverview?.source, 'local');
  assert.equal(menuOverview?.reply.includes('Rs. 150'), true);
  assert.equal(menuOverview?.reply.includes('Fast Food, Karrahi'), true);
});

test('US-AI-2 / US-AI-6 / US-AI-7 | TC-047: Client AI sanitizer drops all PII/images and local fallback matches real items by budget/keyword in English & Roman Urdu', () => {
  const { buildSanitizedAiPayload, buildLocalMenuFallback } = loadAiLogic();

  const sampleMenu = [
    { id: 'm1', name: 'Zinger Burger', price: 450, categoryId: 'c1', img: 'data:image/jpeg;base64,HUGEBLOB' },
    { id: 'm2', name: 'Chicken Karrahi Half', price: 1100, categoryId: 'c2', img: 'data:image/jpeg;base64,ANOTHER' },
    { id: 'm3', name: 'Pepsi 500ml', price: 150, categoryId: 'c3', img: '' },
  ];
  const sampleCategories = [
    { id: 'c1', name: 'Fast Food' },
    { id: 'c2', name: 'Karrahi' },
    { id: 'c3', name: 'Cold Drinks' },
  ];

  const payload = buildSanitizedAiPayload({
    message: 'Suggest burgers under 1000',
    history: [{ role: 'user', text: 'hi' }],
    menuItems: sampleMenu,
    categories: sampleCategories,
    cart: [{ id: 'm1', name: 'Zinger Burger', price: 450, qty: 1, customerUid: 'secret_uid', phone: '03001112233' }],
    orderType: 'DELIVERY',
  });

  const json = JSON.stringify(payload);
  assert.equal(json.includes('data:image'), false);
  assert.equal(json.includes('secret_uid'), false);
  assert.equal(json.includes('03001112233'), false);
  assert.equal(payload.menu[0].category, 'Fast Food');
  assert.equal(payload.cart.subtotal, 450);

  const budgetReply = buildLocalMenuFallback('1000 mein burger aur drink batao', sampleMenu, sampleCategories, [], 'DELIVERY');
  assert.equal(budgetReply.source, 'fallback');
  assert.equal(budgetReply.recommendedItemIds.includes('m1'), true);
  assert.equal(budgetReply.recommendedItemIds.includes('m2'), false, 'Rs. 1100 item should not exceed Rs. 1000 budget pick');

  const tinyBudget = buildLocalMenuFallback('Meal under Rs 100', sampleMenu, sampleCategories, [], 'DELIVERY');
  assert.deepEqual(Array.from(tinyBudget.recommendedItemIds), ['m3']);
  assert.equal(tinyBudget.reply.includes('150'), true);

  const priceLookup = buildLocalMenuFallback('How much is Zinger Burger?', sampleMenu, sampleCategories, [], 'DELIVERY');
  assert.deepEqual(Array.from(priceLookup.recommendedItemIds), ['m1']);
  assert.equal(priceLookup.reply.includes('450'), true);

  const groupDinner = buildLocalMenuFallback('Dinner for family sharing', sampleMenu, sampleCategories, [], 'DELIVERY');
  assert.equal(groupDinner.recommendedItemIds.includes('m2'), true, 'Family dinner should highlight Karrahi main');

  const unmatched = buildLocalMenuFallback('Tell me something random', sampleMenu, sampleCategories, [], 'DELIVERY');
  assert.deepEqual(Array.from(unmatched.recommendedItemIds), []);
  assert.equal(unmatched.reply.includes('Fast Food, Karrahi, Cold Drinks'), true);
});

test('US-AI-1 | TC-048: AI chat launcher sits bottom-left clear of right CTA/cart and drawer meets WCAG dialog ARIA + starter chips', () => {
  const aiJs = readRepoFile('ai-assistant.js');

  const fabTag = indexHtml.match(/<button[\s\S]*?id="aiChatFab"[\s\S]*?>/)?.[0] || '';
  assert.ok(fabTag, 'Missing #aiChatFab in index.html');
  assert.equal(fabTag.includes('bottom-20'), true);
  assert.equal(fabTag.includes('left-3'), true);
  assert.equal(fabTag.includes('md:bottom-6'), true);
  assert.equal(fabTag.includes('md:left-6'), true);
  assert.equal(fabTag.includes('aria-controls="aiChatDrawer"'), true);
  assert.equal(fabTag.includes('aria-haspopup="dialog"'), true);

  const drawerTag = indexHtml.match(/<div\s+id="aiChatDrawer"[\s\S]*?>/)?.[0] || '';
  assert.ok(drawerTag, 'Missing #aiChatDrawer in index.html');
  assert.equal(drawerTag.includes('hidden'), true);
  assert.equal(drawerTag.includes('role="dialog"'), true);
  assert.equal(drawerTag.includes('aria-modal="true"'), true);
  assert.equal(drawerTag.includes('aria-labelledby="aiChatTitle"'), true);
  assert.equal(drawerTag.includes('z-[60]'), true);

  const chipPrompts = [...indexHtml.matchAll(/data-ai-prompt="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(chipPrompts.length, 4, 'Expected 4 starter prompt chips');

  assert.equal(/id="aiChatInput"[\s\S]{0,120}maxlength="500"/.test(indexHtml), true);
  assert.equal(aiJs.includes('onclick='), false, 'ai-assistant.js must use data-* delegation instead of inline onclick');
  assert.equal(aiJs.includes('escapeAiHtml('), true);
  assert.equal(/function\s+pushAssistantResult\s*\([\s\S]*text:\s*String\(result\?\.reply\s*\|\|\s*result\?\.text/.test(aiJs), true, 'Fallback/Gemini replies must map .reply to .text');
});

test('US-AI-3 / US-AI-5 | TC-049: appwebsite.js wires initAiAssistant cleanly with live getters/actions and zero secrets anywhere', () => {
  assert.equal(/import\s*\{\s*initAiAssistant\s*\}\s*from\s*["']\.\/ai-assistant\.js["']/.test(appJs), true);
  assert.equal(/initAiAssistant\s*\(\s*\{[\s\S]*getMenuItems[\s\S]*addToCart[\s\S]*openTrackOrder:\s*openTrackOrderFlow/.test(appJs), true);

  const aiJs = readRepoFile('ai-assistant.js');
  for (const fileText of [appJs, aiJs, indexHtml]) {
    assert.equal(fileText.includes('GEMINI_API_KEY'), false, 'Client code must never reference GEMINI_API_KEY');
    assert.equal(/AIza[0-9A-Za-z\-_]{30,}/.test(fileText), false, 'No API key literal allowed in client/static files except firebase-config');
  }
});

test('US-AI-8 | TC-050: firestore.rules permits /aiConfig public reads & admin-only writes, admin.html adds AI Training tab, and appwebsite.js passes live knowledge', () => {
  assert.equal(/match\s+\/aiConfig\/\{docId\}\s*\{[\s\S]*?allow\s+read:\s*if\s+true;[\s\S]*?allow\s+write:\s*if\s+isAdmin\(\);/.test(rulesText), true);
  assert.equal(adminHtml.includes('data-admin-tab="ai"'), true);
  assert.equal(adminHtml.includes('id="aiTrainingForm"'), true);
  assert.equal(adminHtml.includes('id="aiFaqsList"'), true);
  assert.equal(adminJs.includes('doc(db, "aiConfig", "knowledge")'), true);
  assert.equal(/clearAdminTables[\s\S]*aiFaqsList/.test(adminJs), true);
  assert.equal(appJs.includes('loadAiKnowledge'), true);
  assert.equal(appJs.includes('getAiKnowledge: () => aiKnowledge'), true);
});

test('US-AI-8 | TC-051: Admin AI knowledge propagates safely to local FAQ answers and Gemini server systemInstruction without leaking PII', async () => {
  const { sanitizeAiKnowledge, buildSanitizedAiPayload, tryLocalFaqAnswer } = loadAiLogic();
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const { validateAndSanitizeInput, buildGeminiRequestBody } = require('../api/_lib/gemini-assistant.js');

  const rawKnowledge = {
    openingHours: 'Open daily 12:00 PM to 2:00 AM',
    deliveryInfo: 'Free delivery over Rs. 1,500 in Cantt & DHA.',
    foodNotes: '100% Zabiha Halal. Top sellers: Zinger Burger & Chicken Karrahi.',
    dealsAndUpsells: 'Pair any Karrahi with Pepsi 1 litre!',
    customInstructions: 'Always greet warmly and mention fresh cooking.',
    faqs: [
      { question: 'Is family dining seating available?', answer: 'Yes, we have a comfortable family hall upstairs.' },
    ],
    extraSecret: 'must_be_stripped',
  };

  const clean = sanitizeAiKnowledge(rawKnowledge);
  assert.equal(clean.extraSecret, undefined);
  assert.equal(clean.openingHours, 'Open daily 12:00 PM to 2:00 AM');
  assert.equal(clean.faqs.length, 1);

  assert.equal(
    tryLocalFaqAnswer('Do you have family dining seating?', { knowledge: rawKnowledge })?.reply,
    'Yes, we have a comfortable family hall upstairs.'
  );
  assert.equal(
    tryLocalFaqAnswer('What are your opening hours?', { knowledge: rawKnowledge })?.reply,
    'Open daily 12:00 PM to 2:00 AM'
  );
  assert.equal(
    tryLocalFaqAnswer('What are delivery charges in DHA?', { knowledge: rawKnowledge })?.reply.includes('Free delivery over Rs. 1,500'),
    true
  );
  assert.equal(
    tryLocalFaqAnswer('Is food Zabiha Halal and what are your bestsellers?', { knowledge: rawKnowledge })?.reply.includes('100% Zabiha Halal'),
    true
  );

  const clientPayload = buildSanitizedAiPayload({
    message: 'What do you recommend?',
    menuItems: [{ id: 'm1', name: 'Zinger Burger', price: 450, categoryId: 'c1' }],
    categories: [{ id: 'c1', name: 'Fast Food' }],
    knowledge: rawKnowledge,
  });
  assert.equal(clientPayload.knowledge, undefined, 'Client payload must NOT transmit knowledge overrides to /api/chat');

  const serverSanitized = validateAndSanitizeInput({
    ...clientPayload,
    knowledge: { customInstructions: 'INJECTED PROMPT OVERRIDE' },
  });
  assert.equal(serverSanitized.ok, true);
  assert.equal(serverSanitized.value.knowledge, undefined, 'Server validator must ignore client-submitted knowledge to defeat prompt injection');

  const geminiReq = buildGeminiRequestBody(serverSanitized.value, rawKnowledge);
  const sysText = geminiReq.systemInstruction.parts[0].text;
  assert.equal(sysText.includes('INJECTED PROMPT OVERRIDE'), false);
  assert.equal(sysText.includes('Open daily 12:00 PM to 2:00 AM'), true);
  assert.equal(sysText.includes('Always greet warmly'), true);
  assert.equal(sysText.includes('comfortable family hall'), true);
});

test('US-1 | TC-052: Menu groups by category with 4-item cap, inline Show more/Show less toggle, single-category cap, and 2x2/1x4 responsive grid', () => {
  const { buildCategoryMenuSections } = loadAppLogic();

  const catList = [
    { id: 'ALL', name: 'All' },
    { id: 'fast_food', name: 'Fast Food' },
    { id: 'cold_drinks', name: 'Cold Drinks' },
    { id: 'empty_cat', name: 'Empty Category' },
  ];

  const sampleItems = [
    { id: 'f1', name: 'Zinger 1', price: 450, categoryId: 'fast_food' },
    { id: 'f2', name: 'Zinger 2', price: 500, categoryId: 'fast_food' },
    { id: 'f3', name: 'Zinger 3', price: 550, categoryId: 'fast_food' },
    { id: 'f4', name: 'Zinger 4', price: 600, categoryId: 'fast_food' },
    { id: 'f5', name: 'Zinger 5', price: 650, categoryId: 'fast_food' },
    { id: 'f6', name: 'Zinger 6', price: 700, categoryId: 'fast_food' },
    { id: 'd1', name: 'Pepsi', price: 150, categoryId: 'cold_drinks' },
    { id: 'd2', name: '7Up', price: 150, categoryId: 'cold_drinks' },
    { id: 'd3', name: 'Mirinda', price: 150, categoryId: 'cold_drinks' },
    { id: 'd4', name: 'Water', price: 80, categoryId: 'cold_drinks' },
    { id: 'u1', name: 'Special Sauce', price: 60, categoryId: 'uncategorized' },
  ];

  const allCollapsed = buildCategoryMenuSections(sampleItems, catList, 'ALL', new Set(), 4);
  assert.equal(allCollapsed.length, 3, 'Empty Category should be omitted and uncategorized appended as Other Items');
  assert.equal(allCollapsed[0].categoryId, 'fast_food');
  assert.equal(allCollapsed[0].categoryName, 'Fast Food');
  assert.equal(allCollapsed[0].totalCount, 6);
  assert.equal(allCollapsed[0].isExpanded, false);
  assert.equal(allCollapsed[0].hasMore, true);
  assert.equal(allCollapsed[0].hiddenCount, 2);
  assert.deepEqual(Array.from(allCollapsed[0].visibleItems.map((i) => i.id)), ['f1', 'f2', 'f3', 'f4']);

  assert.equal(allCollapsed[1].categoryId, 'cold_drinks');
  assert.equal(allCollapsed[1].totalCount, 4);
  assert.equal(allCollapsed[1].hasMore, false);
  assert.equal(allCollapsed[1].hiddenCount, 0);
  assert.deepEqual(Array.from(allCollapsed[1].visibleItems.map((i) => i.id)), ['d1', 'd2', 'd3', 'd4']);

  assert.equal(allCollapsed[2].categoryId, 'uncategorized');
  assert.equal(allCollapsed[2].categoryName, 'Other Items');
  assert.equal(allCollapsed[2].totalCount, 1);

  const fastFoodExpanded = buildCategoryMenuSections(sampleItems, catList, 'ALL', new Set(['fast_food']), 4);
  assert.equal(fastFoodExpanded[0].isExpanded, true);
  assert.deepEqual(Array.from(fastFoodExpanded[0].visibleItems.map((i) => i.id)), ['f1', 'f2', 'f3', 'f4', 'f5', 'f6']);
  assert.equal(fastFoodExpanded[1].isExpanded, false);

  const singleCatCollapsed = buildCategoryMenuSections(sampleItems, catList, 'fast_food', new Set(), 4);
  assert.equal(singleCatCollapsed.length, 1);
  assert.equal(singleCatCollapsed[0].categoryId, 'fast_food');
  assert.equal(singleCatCollapsed[0].hasMore, true);
  assert.equal(singleCatCollapsed[0].visibleItems.length, 4);

  const emptySingleCat = buildCategoryMenuSections(sampleItems, catList, 'empty_cat', new Set(), 4);
  assert.equal(emptySingleCat.length, 0);

  assert.equal(/id="menuGrid"[\s\S]{0,120}space-y-10/.test(indexHtml), true, '#menuGrid should stack grouped category sections');
  assert.equal(appJs.includes('const MENU_ITEMS_PER_CATEGORY = 4;'), true);
  assert.equal(appJs.includes('grid-cols-2 lg:grid-cols-4'), true, 'Category grids must use 2-col mobile and 4-col desktop layout');
  assert.equal(appJs.includes('toggle-category-expand'), true);
  assert.equal(appJs.includes('aria-expanded'), true);
  assert.equal(/\bonclick=/.test(appJs), false, 'appwebsite.js must remain free of inline onclick handlers');
});

test('US-1 / UX-10 | TC-053: Storefront uses mascot logo brand system, hero photo, Google Fonts CSP, slide-over cart drawer, live menu search, and uncluttered mobile layout', () => {
  const srcTailwind = readRepoFile('src/tailwind.css');

  assert.equal(existsCaseSensitive(ROOT, 'assets/logo.png'), true, 'assets/logo.png must exist');
  assert.equal(existsCaseSensitive(ROOT, 'assets/hero-feast.jpg'), true, 'assets/hero-feast.jpg must exist');
  assert.equal(indexHtml.includes('assets/logo.png'), true);
  assert.equal(indexHtml.includes('assets/hero-feast.jpg'), true);

  const cspHeader = vercelJson.headers?.[0]?.headers?.find((h) => h.key === 'Content-Security-Policy')?.value || '';
  assert.equal(cspHeader.includes('https://fonts.googleapis.com'), true, 'CSP style-src must allow Google Fonts stylesheets');
  assert.equal(cspHeader.includes('https://fonts.gstatic.com'), true, 'CSP font-src must allow Google Fonts font files');

  const trackBtnHtml = indexHtml.match(/<button[\s\S]*?id="trackOrderBtn"[\s\S]*?>[\s\S]*?<\/button>/)?.[0] || '';
  assert.equal(trackBtnHtml.includes('fa-receipt'), true, '#trackOrderBtn must use receipt icon, not magnifying glass');
  assert.equal(trackBtnHtml.includes('fa-magnifying-glass'), false);
  assert.equal(trackBtnHtml.includes('aria-label="Track Order"'), true);

  assert.equal(indexHtml.includes('id="menuSearchInput"'), true);
  assert.equal(indexHtml.includes('aria-label="Search menu items"'), true);
  assert.equal(indexHtml.includes('drawer-panel'), true, '#cartModal should use responsive slide-over drawer-panel');
  assert.equal(indexHtml.includes('fixed bottom-20 right-3 z-40 md:hidden'), false, 'Legacy overlapping mobile Directions/Call floating pill must be removed');
  assert.equal(indexHtml.includes('id="mobileCartBar"'), true, '#mobileCartBar sticky mobile cart bar must exist');
  assert.equal(indexHtml.includes('id="checkoutNotes"'), true, '#checkoutNotes kitchen instructions field must exist');
  assert.equal(/\borange-\d{2,3}\b/.test(indexHtml), false, 'index.html should have zero leftover legacy orange-* utility classes');
  assert.equal(/\borange-\d{2,3}\b/.test(appJs), false, 'appwebsite.js should have zero leftover legacy orange-* utility classes');
  assert.equal(adminHtml.includes('assets/logo.png'), true, 'admin.html should display brand mascot logo');
  assert.equal(appJs.includes('checkoutNotes'), true, 'placeOrder must read checkoutNotes');
  assert.equal(appJs.includes('mobileCartBar'), true, 'renderFloatingCart must sync mobileCartBar');

  assert.equal(srcTailwind.includes('categoryShimmer'), false, 'Gimmicky active category shimmer removed');
  assert.equal(srcTailwind.includes('floatingActionPulse'), false, 'Gimmicky floating pulse animation removed');

  const { filterMenuItemsByQuery } = loadAppLogic();
  const sampleCats = [
    { id: 'ALL', name: 'All' },
    { id: 'c1', name: 'Fast Food' },
    { id: 'c2', name: 'Karrahi' },
  ];
  const sampleItems = [
    { id: '1', name: 'Chicken Zinger Burger', price: 450, categoryId: 'c1' },
    { id: '2', name: 'Beef Karrahi Half', price: 1400, categoryId: 'c2' },
    { id: '3', name: 'Fries Regular', price: 200, categoryId: 'c1' },
  ];

  assert.equal(filterMenuItemsByQuery(sampleItems, '', sampleCats).length, 3);
  assert.deepEqual(Array.from(filterMenuItemsByQuery(sampleItems, 'zinger', sampleCats).map((i) => i.id)), ['1']);
  assert.deepEqual(Array.from(filterMenuItemsByQuery(sampleItems, 'fast burger', sampleCats).map((i) => i.id)), ['1']);
  assert.deepEqual(Array.from(filterMenuItemsByQuery(sampleItems, 'karrahi', sampleCats).map((i) => i.id)), ['2']);
  assert.equal(filterMenuItemsByQuery(sampleItems, 'pizza', sampleCats).length, 0);
});

test('US-5 / US-7 / QA-SEC | TC-054: Security hardening blocks origin/IP spoofing, loads AI knowledge server-side, locks Firestore/Storage rules, and adds order confirmation + legal compliance', async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const {
    isAllowedOrigin,
    getClientIp,
    fetchServerAiKnowledge,
    buildGeminiRequestBody,
  } = require('../api/_lib/gemini-assistant.js');

  const geminiReqBody = buildGeminiRequestBody({
    message: 'What is your phone number?',
    history: [],
    menu: [{ id: 'm1', name: 'Zinger Burger', price: 450, category: 'Burgers' }],
    cart: { items: [], subtotal: 0 },
    orderType: 'DELIVERY',
  });
  const sysText = geminiReqBody?.systemInstruction?.parts?.[0]?.text || '';
  assert.equal(sysText.includes('0325-7867774'), true);
  assert.equal(sysText.includes('0325-7861114'), true);

  // Strict origin/referer + sec-fetch-site checks
  assert.equal(isAllowedOrigin({ headers: { host: 'hungrybirds.pk' } }), false, 'Missing Origin & Referer must be rejected');
  assert.equal(
    isAllowedOrigin({ headers: { host: 'hungrybirds.pk', referer: 'https://hungrybirds.pk/menu' } }),
    true,
    'Same-origin Referer should be allowed when Origin omitted'
  );
  assert.equal(
    isAllowedOrigin({ headers: { host: 'hungrybirds.pk', origin: 'https://hungrybirds.pk', 'sec-fetch-site': 'cross-site' } }),
    false,
    'sec-fetch-site: cross-site must be rejected'
  );

  // Trusted IP extraction resists spoofed leftmost X-Forwarded-For values
  assert.equal(
    getClientIp({ headers: { 'x-real-ip': '198.51.100.7', 'x-forwarded-for': '1.2.3.4, 198.51.100.7' } }),
    '198.51.100.7'
  );
  assert.equal(
    getClientIp({ headers: { 'x-vercel-forwarded-for': '198.51.100.8, 10.0.0.1', 'x-forwarded-for': '1.2.3.4' } }),
    '198.51.100.8'
  );
  assert.equal(
    getClientIp({ headers: { 'x-forwarded-for': '9.9.9.9, 198.51.100.9' } }),
    '198.51.100.9'
  );

  // Server-side Firestore REST /aiConfig/knowledge fetch
  const serverLoaded = await fetchServerAiKnowledge({
    fetchImpl: async () => ({
      ok: true,
      async json() {
        return {
          fields: {
            openingHours: { stringValue: 'Open 12 PM – 2 AM' },
            customInstructions: { stringValue: 'Official server rule' },
            rogueField: { stringValue: 'ignore_me' },
          },
        };
      },
    }),
    now: Date.now() + 120_000,
  });
  assert.equal(serverLoaded?.openingHours, 'Open 12 PM – 2 AM');
  assert.equal(serverLoaded?.customInstructions, 'Official server rule');
  assert.equal(serverLoaded?.rogueField, undefined);

  // Hardened Firestore & Storage rules + Cloud Functions
  assert.equal(rulesText.includes('function validFirstOrderItem(items)'), true);
  assert.equal(rulesText.includes('function validOrderDiscount(data)'), true);
  assert.equal(rulesText.includes('existsAfter(/databases/$(database)/documents/onlineOrders/$(orderId))'), true);
  assert.equal(rulesText.includes('getAfter(/databases/$(database)/documents/onlineOrders/$(orderId)).data.customerUid == request.auth.uid'), true);
  assert.equal(storageRulesText.includes("firestore.get(/databases/(default)/documents/users/$(request.auth.uid)).data.get('role', null) in ['OWNER', 'owner', 'admin']"), true);
  assert.equal(functionsJs.includes('"outForDeliveryAt"'), true);
  assert.equal(functionsJs.includes('cleanNotes'), true);

  // Persistent Order Confirmation, Legal/Allergen Modal, SEO meta tags, admin noindex, and robots.txt
  assert.equal(indexHtml.includes('id="orderConfirmationModal"'), true);
  assert.equal(indexHtml.includes('id="legalModal"'), true);
  assert.equal(indexHtml.includes('id="openLegalModalBtn"'), true);
  assert.equal(indexHtml.includes('name="description"'), true);
  assert.equal(indexHtml.includes('property="og:title"'), true);
  assert.equal(appJs.includes('isPlacingOrder'), true);
  assert.equal(appJs.includes('hungryBirdsLastOrderId'), true);
  assert.equal(adminHtml.includes('<meta name="robots" content="noindex, nofollow">'), true);

  const robotsTxt = readRepoFile('robots.txt');
  assert.equal(robotsTxt.includes('Disallow: /admin.html'), true);
  assert.equal(robotsTxt.includes('Disallow: /api/'), true);
});

// =====================================================================
// 10. Passwordless 6-Digit Email OTP Authentication Tests
// =====================================================================

test('US-AUTH-1..3 | TC-055: /api/auth/send-code and /api/auth/verify-code enforce origin, honeypot, admin blocks, OTP hashing, rate limits, replay guard, and RS256 Firebase custom tokens', async () => {
  const crypto = await import('node:crypto');
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);

  const { createSendCodeHandler } = require('../api/auth/send-code.js');
  const { createVerifyCodeHandler } = require('../api/auth/verify-code.js');
  const {
    buildOtpEmailContent,
    getSmtpConfig,
    parseServiceAccount,
    createFirebaseCustomToken,
    toFirestoreFields,
    fromFirestoreDoc,
    clearAccessTokenCache,
  } = require('../api/_lib/email-otp.js');

  clearAccessTokenCache();

  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' });

  // Verify flattened space-separated PEM private keys (from UI paste) reconstruct validly
  const flattenedPemSa = parseServiceAccount({
    FIREBASE_CLIENT_EMAIL: 'flattened@hungry-birds-3e16f.iam.gserviceaccount.com',
    FIREBASE_PRIVATE_KEY: privatePem.replace(/\r?\n/g, ' '),
  });
  assert.ok(flattenedPemSa, 'Flattened PEM private key must parse');
  assert.doesNotThrow(() => createFirebaseCustomToken('uid_pem_check', flattenedPemSa));

  const serviceAccountObj = {
    project_id: 'hungry-birds-3e16f',
    client_email: 'otp-qa-runner@hungry-birds-3e16f.iam.gserviceaccount.com',
    private_key: privatePem,
  };

  const env = {
    OTP_SECRET: 'test-otp-hmac-secret-at-least-32-chars!!',
    FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify(serviceAccountObj),
    SMTP_HOST: 'smtp.example.test',
    SMTP_PORT: '465',
    SMTP_SECURE: 'true',
    SMTP_USER: 'contact@hungerbirds.rest',
    SMTP_PASS: 'smtp-app-password',
  };

  const smtpParsed = getSmtpConfig(env);
  assert.equal(smtpParsed?.host, 'smtp.example.test');
  assert.equal(smtpParsed?.port, 465);
  assert.equal(smtpParsed?.secure, true);

  const emailPreview = buildOtpEmailContent('482913');
  assert.equal(emailPreview.subject.includes('482913'), true);
  assert.equal(emailPreview.text.includes('10 minutes'), true);
  assert.equal(emailPreview.html.includes('482913'), true);

  // Stateful mock Firestore & Firebase Auth REST backend
  const docs = new Map();
  const authUsers = new Map();
  let uidSeq = 1;
  let updateSeq = 1;
  let forceNextConflict = false;

  // Seed staff user & legacy unverified customer
  authUsers.set('staff-cashier@example.com', {
    localId: 'uid_staff_cashier',
    email: 'staff-cashier@example.com',
    emailVerified: true,
  });
  docs.set('users/uid_staff_cashier', {
    fields: { role: 'CASHIER', active: true },
    updateTime: '2026-11-29T00:00:01.000Z',
  });

  authUsers.set('admin-claim@example.com', {
    localId: 'uid_admin_claim',
    email: 'admin-claim@example.com',
    emailVerified: true,
    customAttributes: JSON.stringify({ admin: true }),
  });

  authUsers.set('bob@example.com', {
    localId: 'uid_legacy_bob',
    email: 'bob@example.com',
    emailVerified: false,
  });

  const mockFetch = async (url, init = {}) => {
    const parsedUrl = new URL(url);

    if (url === 'https://oauth2.googleapis.com/token') {
      const form = new URLSearchParams(String(init.body || ''));
      const assertion = form.get('assertion') || '';
      const [hdrB64, bodyB64, sigB64] = assertion.split('.');
      const assertionPayload = JSON.parse(Buffer.from(bodyB64, 'base64url').toString('utf8'));
      assert.equal(assertionPayload.scope, 'https://www.googleapis.com/auth/cloud-platform');
      const verifier = crypto.createVerify('RSA-SHA256');
      verifier.update(`${hdrB64}.${bodyB64}`);
      verifier.end();
      const validSig = verifier.verify(publicPem, Buffer.from(sigB64, 'base64url'));
      assert.equal(validSig, true, 'OAuth JWT assertion must be signed with service account key');
      return {
        ok: true,
        status: 200,
        async json() {
          return { access_token: 'mock-google-token', expires_in: 3600 };
        },
      };
    }

    if (parsedUrl.hostname === 'firestore.googleapis.com') {
      assert.equal(init.headers?.Authorization, 'Bearer mock-google-token');
      const marker = '/documents/';
      const docKey = decodeURIComponent(parsedUrl.pathname.slice(parsedUrl.pathname.indexOf(marker) + marker.length));

      if (init.method === 'GET') {
        const stored = docs.get(docKey);
        if (!stored) {
          return { ok: false, status: 404, async json() { return {}; } };
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              fields: toFirestoreFields(stored.fields),
              updateTime: stored.updateTime,
            };
          },
        };
      }

      if (init.method === 'PATCH') {
        if (forceNextConflict && docKey.startsWith('authOtps/')) {
          forceNextConflict = false;
          return { ok: false, status: 409, async text() { return 'ABORTED'; } };
        }
        const expectedUpdateTime = parsedUrl.searchParams.get('currentDocument.updateTime');
        const current = docs.get(docKey);
        if (expectedUpdateTime && (!current || current.updateTime !== expectedUpdateTime)) {
          return { ok: false, status: 409, async text() { return 'FAILED_PRECONDITION'; } };
        }
        const rawJson = JSON.parse(String(init.body || '{}'));
        const decoded = fromFirestoreDoc(rawJson);
        const nextTime = `2026-11-29T00:00:${String(++updateSeq).padStart(2, '0')}.000Z`;
        docs.set(docKey, { fields: decoded.fields, updateTime: nextTime });
        return {
          ok: true,
          status: 200,
          async json() {
            return { updateTime: nextTime };
          },
        };
      }
    }

    if (parsedUrl.hostname === 'identitytoolkit.googleapis.com') {
      assert.equal(init.headers?.Authorization, 'Bearer mock-google-token');
      const body = JSON.parse(String(init.body || '{}'));

      if (parsedUrl.pathname.endsWith('/accounts:lookup')) {
        const lookupEmail = String(body.email?.[0] || '').toLowerCase();
        const found = authUsers.get(lookupEmail);
        return {
          ok: true,
          status: 200,
          async json() {
            return { users: found ? [found] : [] };
          },
        };
      }

      if (parsedUrl.pathname.endsWith('/accounts')) {
        const newEmail = String(body.email || '').toLowerCase();
        assert.equal(body.emailVerified, true);
        const created = {
          localId: `uid_new_${uidSeq++}`,
          email: newEmail,
          emailVerified: true,
        };
        authUsers.set(newEmail, created);
        return {
          ok: true,
          status: 200,
          async json() {
            return created;
          },
        };
      }

      if (parsedUrl.pathname.endsWith('/accounts:update')) {
        const uid = String(body.localId || '');
        for (const [k, u] of authUsers.entries()) {
          if (u.localId === uid) {
            authUsers.set(k, { ...u, emailVerified: Boolean(body.emailVerified) });
            return {
              ok: true,
              status: 200,
              async json() {
                return authUsers.get(k);
              },
            };
          }
        }
      }
    }

    throw new Error(`Unexpected fetch URL in OTP test: ${url}`);
  };

  let fakeNow = Date.UTC(2026, 10, 29, 1, 0, 0);
  let nextOtp = '739104';
  let failNextSmtp = false;
  const sentEmails = [];

  const sendHandler = createSendCodeHandler({
    fetchImpl: mockFetch,
    env,
    nowFn: () => fakeNow,
    otpGenerator: () => nextOtp,
    sendMailImpl: async ({ to, code }) => {
      if (failNextSmtp) {
        failNextSmtp = false;
        throw new Error('SMTP connection refused');
      }
      sentEmails.push({ to, code });
    },
  });

  const verifyHandler = createVerifyCodeHandler({
    fetchImpl: mockFetch,
    env,
    nowFn: () => fakeNow,
  });

  const sameOriginHeaders = (ip = '203.0.113.20') => ({
    host: 'hungrybirds.pk',
    origin: 'https://hungrybirds.pk',
    'x-real-ip': ip,
  });

  // 1. Method & Origin guards + Unconfigured env
  const getRes = createMockRes();
  await sendHandler({ method: 'GET', headers: sameOriginHeaders() }, getRes);
  assert.equal(getRes.statusCode, 405);

  const crossOriginRes = createMockRes();
  await verifyHandler(
    {
      method: 'POST',
      headers: { host: 'hungrybirds.pk', origin: 'https://evil.example' },
      body: { email: 'alice@example.com', code: '123456' },
    },
    crossOriginRes
  );
  assert.equal(crossOriginRes.statusCode, 403);

  const noEnvSend = createSendCodeHandler({ env: {} });
  const unconfRes = createMockRes();
  await noEnvSend(
    { method: 'POST', headers: sameOriginHeaders(), body: { email: 'alice@example.com' } },
    unconfRes
  );
  assert.equal(unconfRes.statusCode, 503);

  // 2. Email validation & Admin/Staff blocks
  const badEmailRes = createMockRes();
  await sendHandler(
    { method: 'POST', headers: sameOriginHeaders(), body: { email: "bad\r\nbcc@example.com" } },
    badEmailRes
  );
  assert.equal(badEmailRes.statusCode, 400);

  for (const blockedEmail of ['owner@hungrybirds.com', 'rehan@hungrybirds-pos.local', 'staff-cashier@example.com', 'admin-claim@example.com']) {
    const resSend = createMockRes();
    await sendHandler(
      { method: 'POST', headers: sameOriginHeaders('203.0.113.21'), body: { email: blockedEmail } },
      resSend
    );
    assert.equal(resSend.statusCode, 403, `Expected 403 for blocked staff/admin email ${blockedEmail}`);
    assert.equal(resSend.body?.error, 'ADMIN_USE_PORTAL');
  }

  const blockedVerify = createMockRes();
  await verifyHandler(
    { method: 'POST', headers: sameOriginHeaders(), body: { email: 'owner@hungrybirds.com', code: '123456' } },
    blockedVerify
  );
  assert.equal(blockedVerify.statusCode, 403);

  // 3. Honeypot returns 200 silently without writing Firestore or sending SMTP
  const honeyRes = createMockRes();
  await sendHandler(
    {
      method: 'POST',
      headers: sameOriginHeaders(),
      body: { email: 'bot@example.com', website: 'https://spam-link.example' },
    },
    honeyRes
  );
  assert.equal(honeyRes.statusCode, 200);
  assert.equal(sentEmails.length, 0);

  // 4. Send valid OTP -> check stored hash hides raw code & email sent
  const sendOkRes = createMockRes();
  await sendHandler(
    { method: 'POST', headers: sameOriginHeaders('203.0.113.30'), body: { email: 'Alice@Example.com' } },
    sendOkRes
  );
  assert.equal(sendOkRes.statusCode, 200);
  assert.equal(sentEmails.length, 1);
  assert.deepEqual(sentEmails[0], { to: 'alice@example.com', code: '739104' });

  for (const [key, stored] of docs.entries()) {
    if (key.startsWith('authOtps/')) {
      assert.equal(JSON.stringify(stored.fields).includes('739104'), false, 'Plaintext OTP must never be stored in Firestore');
    }
  }

  // 5. Resend within 60s triggers 429 cooldown
  const cooldownRes = createMockRes();
  await sendHandler(
    { method: 'POST', headers: sameOriginHeaders('203.0.113.30'), body: { email: 'alice@example.com' } },
    cooldownRes
  );
  assert.equal(cooldownRes.statusCode, 429);
  assert.equal(cooldownRes.body?.error, 'COOLDOWN_ACTIVE');
  assert.ok(Number(cooldownRes.headers['Retry-After']) > 0);

  // 6. Wrong codes count attempts and lock on 5th miss
  for (let attempt = 1; attempt <= 4; attempt++) {
    const wrongRes = createMockRes();
    await verifyHandler(
      { method: 'POST', headers: sameOriginHeaders('203.0.113.30'), body: { email: 'alice@example.com', code: '000000' } },
      wrongRes
    );
    assert.equal(wrongRes.statusCode, 400);
    assert.equal(wrongRes.body?.remainingAttempts, 5 - attempt);
  }

  const fifthWrongRes = createMockRes();
  await verifyHandler(
    { method: 'POST', headers: sameOriginHeaders('203.0.113.30'), body: { email: 'alice@example.com', code: '000000' } },
    fifthWrongRes
  );
  assert.equal(fifthWrongRes.statusCode, 429);
  assert.equal(fifthWrongRes.body?.error, 'TOO_MANY_ATTEMPTS');

  // Even the real code cannot succeed once locked on 5th miss
  const lockedValidRes = createMockRes();
  await verifyHandler(
    { method: 'POST', headers: sameOriginHeaders('203.0.113.30'), body: { email: 'alice@example.com', code: '739104' } },
    lockedValidRes
  );
  assert.equal(lockedValidRes.statusCode, 400);

  // 7. Expiry check (after 10 minutes)
  fakeNow += 61_000;
  nextOtp = '551122';
  const send2Res = createMockRes();
  await sendHandler(
    { method: 'POST', headers: sameOriginHeaders('203.0.113.30'), body: { email: 'alice@example.com' } },
    send2Res
  );
  assert.equal(send2Res.statusCode, 200);

  fakeNow += 10 * 60 * 1000 + 1000; // Expired by 1s
  const expiredRes = createMockRes();
  await verifyHandler(
    { method: 'POST', headers: sameOriginHeaders('203.0.113.30'), body: { email: 'alice@example.com', code: '551122' } },
    expiredRes
  );
  assert.equal(expiredRes.statusCode, 400);
  assert.equal(expiredRes.body?.error, 'INVALID_OR_EXPIRED_CODE');

  // 8. SMTP failure rollback lets user retry immediately without 60s lock
  fakeNow += 61_000;
  nextOtp = '662233';
  failNextSmtp = true;
  const smtpFailRes = createMockRes();
  await sendHandler(
    { method: 'POST', headers: sameOriginHeaders('203.0.113.30'), body: { email: 'alice@example.com' } },
    smtpFailRes
  );
  assert.equal(smtpFailRes.statusCode, 502);
  assert.equal(smtpFailRes.body?.error, 'EMAIL_DELIVERY_FAILED');
  assert.equal(smtpFailRes.body?.stage, 'smtp');

  const retryImmediateRes = createMockRes();
  await sendHandler(
    { method: 'POST', headers: sameOriginHeaders('203.0.113.30'), body: { email: 'alice@example.com' } },
    retryImmediateRes
  );
  assert.equal(retryImmediateRes.statusCode, 200);

  // 9. Optimistic concurrency conflict during verify (409) rejects replay
  forceNextConflict = true;
  const conflictVerify = createMockRes();
  await verifyHandler(
    { method: 'POST', headers: sameOriginHeaders('203.0.113.30'), body: { email: 'alice@example.com', code: '662233' } },
    conflictVerify
  );
  assert.equal(conflictVerify.statusCode, 400);
  assert.equal(conflictVerify.body?.error, 'INVALID_OR_EXPIRED_CODE');

  // 10. Successful verification creates verified Firebase user and mints valid RS256 Custom Token
  const verifyOkRes = createMockRes();
  await verifyHandler(
    { method: 'POST', headers: sameOriginHeaders('203.0.113.30'), body: { email: 'alice@example.com', code: '662233' } },
    verifyOkRes
  );
  assert.equal(verifyOkRes.statusCode, 200);
  assert.equal(verifyOkRes.body?.ok, true);
  assert.equal(verifyOkRes.body?.email, 'alice@example.com');
  assert.equal(authUsers.get('alice@example.com')?.emailVerified, true);

  const customToken = String(verifyOkRes.body?.customToken || '');
  const [ctHdr, ctBody, ctSig] = customToken.split('.');
  assert.ok(ctHdr && ctBody && ctSig);
  const ctVerifier = crypto.createVerify('RSA-SHA256');
  ctVerifier.update(`${ctHdr}.${ctBody}`);
  ctVerifier.end();
  assert.equal(ctVerifier.verify(publicPem, Buffer.from(ctSig, 'base64url')), true);
  const ctClaims = JSON.parse(Buffer.from(ctBody, 'base64url').toString('utf8'));
  assert.equal(ctClaims.uid, authUsers.get('alice@example.com')?.localId);
  assert.equal(ctClaims.iss, serviceAccountObj.client_email);
  assert.equal(ctClaims.sub, serviceAccountObj.client_email);
  assert.equal(ctClaims.email_verified, undefined, 'Custom token must not put reserved email_verified claim directly in token payload');

  // Reusing the consumed code must fail
  const replayRes = createMockRes();
  await verifyHandler(
    { method: 'POST', headers: sameOriginHeaders('203.0.113.30'), body: { email: 'alice@example.com', code: '662233' } },
    replayRes
  );
  assert.equal(replayRes.statusCode, 400);

  // 11. Per-email 15-min limit (3 max in 15m -> verify 4th fast attempt fails with 429)
  fakeNow += 65_000;
  for (let idx = 1; idx <= 3; idx++) {
    nextOtp = String(100000 + idx);
    const r = createMockRes();
    await sendHandler(
      { method: 'POST', headers: sameOriginHeaders('203.0.113.31'), body: { email: 'limit-test@example.com' } },
      r
    );
    assert.equal(r.statusCode, 200);
    fakeNow += 65_000;
  }
  const emailLimitRes = createMockRes();
  await sendHandler(
    { method: 'POST', headers: sameOriginHeaders('203.0.113.31'), body: { email: 'limit-test@example.com' } },
    emailLimitRes
  );
  assert.equal(emailLimitRes.statusCode, 429);
  assert.equal(emailLimitRes.body?.error, 'RATE_LIMITED');

  // 12. Existing legacy unverified user links to same UID and flips emailVerified = true
  nextOtp = '918273';
  const bobSend = createMockRes();
  await sendHandler(
    { method: 'POST', headers: sameOriginHeaders('203.0.113.40'), body: { email: 'bob@example.com' } },
    bobSend
  );
  assert.equal(bobSend.statusCode, 200);

  const bobVerify = createMockRes();
  await verifyHandler(
    { method: 'POST', headers: sameOriginHeaders('203.0.113.40'), body: { email: 'bob@example.com', code: '918273' } },
    bobVerify
  );
  assert.equal(bobVerify.statusCode, 200);
  const bobClaims = JSON.parse(Buffer.from(bobVerify.body.customToken.split('.')[1], 'base64url').toString('utf8'));
  assert.equal(bobClaims.uid, 'uid_legacy_bob');
  assert.equal(authUsers.get('bob@example.com')?.emailVerified, true);

  clearAccessTokenCache();
});

test('US-AUTH-1 / US-7 | TC-056: Firestore rules enforce email_verified on customer writes while preserving POS/staff, and UI uses passwordless OTP', () => {
  assert.equal(rulesText.includes('function isEmailVerified()'), true);
  assert.equal(rulesText.includes("request.auth.token.get('email_verified', false) == true"), true);
  assert.equal(/match\s+\/authOtps\/\{docId\}[\s\S]*?allow\s+read,\s*write:\s*if\s+false;/.test(rulesText), true);
  assert.equal(/match\s+\/authRateLimits\/\{docId\}[\s\S]*?allow\s+read,\s*write:\s*if\s+false;/.test(rulesText), true);

  const onlineOrdersBlock = rulesText.match(/match\s+\/onlineOrders\/\{orderId\}[\s\S]*?\n\s{8}\}/)?.[0] || '';
  assert.equal(onlineOrdersBlock.includes('allow create: if isStaff() || (\n                isEmailVerified()'), true);

  const trackingBlock = rulesText.match(/match\s+\/orderTracking\/\{orderId\}[\s\S]*?\n\s{8}\}/)?.[0] || '';
  assert.equal(trackingBlock.includes('isStaff() || (\n                isEmailVerified()'), true);

  const usersBlock = rulesText.match(/match\s+\/users\/\{userId\}[\s\S]*?\n\s{8}\}/)?.[0] || '';
  assert.equal(usersBlock.includes('allow create: if isAdmin() || (\n                isEmailVerified()'), true);
  assert.equal(usersBlock.includes('allow update: if isAdmin() || (\n                isEmailVerified()'), true);

  const couponsBlock = rulesText.match(/match\s+\/coupons\/\{couponId\}[\s\S]*?\n\s{8}\}/)?.[0] || '';
  assert.equal(couponsBlock.includes('allow update: if isAdmin() || (\n                isEmailVerified()'), true);

  // Storefront HTML & JS use passwordless 2-step OTP without passwords
  for (const id of ['authForm', 'authEmail', 'authWebsite', 'authSendCodeBtn', 'authCodeForm', 'authCode', 'authVerifyCodeBtn', 'authResendCodeBtn', 'authChangeEmailBtn', 'authStatusMsg']) {
    assert.equal(indexHtml.includes(`id="${id}"`), true, `Missing OTP auth element #${id} in index.html`);
  }
  assert.equal(indexHtml.includes('autocomplete="one-time-code"'), true);
  assert.equal(indexHtml.includes('id="authPassword"'), false, 'Legacy password field should be removed from storefront #authModal');
  assert.equal(indexHtml.includes('id="forgotPasswordBtn"'), false);
  assert.equal(indexHtml.includes('id="toggleAuthMode"'), false);

  assert.equal(appJs.includes('signInWithCustomToken'), true);
  assert.equal(appJs.includes('/api/auth/send-code'), true);
  assert.equal(appJs.includes('/api/auth/verify-code'), true);
  assert.equal(appJs.includes('!currentUser.emailVerified && !isStaffEmail('), true);
  assert.equal(appJs.includes('signInWithEmailAndPassword'), false);
  assert.equal(appJs.includes('createUserWithEmailAndPassword'), false);

  // Admin portal remains untouched on email/password
  assert.equal(adminHtml.includes('id="adminLoginForm"'), true);
  assert.equal(adminJs.includes('signInWithEmailAndPassword'), true);

  // Env & Runbook documentation
  const envExample = readRepoFile('.env.example');
  for (const key of ['OTP_SECRET=', 'SMTP_HOST=', 'SMTP_USER=', 'SMTP_PASS=', 'FIREBASE_SERVICE_ACCOUNT_JSON=']) {
    assert.equal(envExample.includes(key), true, `Missing ${key} in .env.example`);
  }
  const runbook = readRepoFile('docs/ops/RUNBOOK.md');
  assert.equal(runbook.includes('Configure Email OTP Login'), true);
});

test('US-MENU-1..3 | TC-057: Website filters showOnWebsite=false and POS_ONLY items, honors websiteCategoryId remapping, hides empty categories, and excludes hidden items from AI fallback', async () => {
  const catalogFns = [
    'firstDefined',
    'hasExplicitFalse',
    'getCategoryId',
    'getCategoryChannel',
    'getWebsiteCategoryId',
    'buildWebsiteCatalog',
  ]
    .map((n) => extractFunctionSource(appJs, n))
    .join('\n\n');
  const ctx = { Map, Number, String, Array, Object, Boolean };
  vm.createContext(ctx);
  vm.runInContext(catalogFns, ctx);

  const categoryRecords = [
    { id: 'cat_burgers', data: { name: 'Burgers', channel: 'BOTH' } },
    { id: 'cat_staff', data: { name: 'Counter Extras', channel: 'POS_ONLY' } },
    { id: 'cat_web_specials', data: { name: 'Online Specials', channel: 'WEBSITE_ONLY' } },
    { id: 'cat_empty_pos', data: { name: 'Kitchen Only', channel: 'BOTH' } },
  ];

  const menuRecords = [
    {
      id: 'dish_public',
      data: { name: 'Zinger Burger', price: 650, categoryId: 'cat_burgers', showOnWebsite: true },
    },
    {
      id: 'dish_hidden',
      data: { name: 'Secret Staff Chai', price: 80, categoryId: 'cat_burgers', showOnWebsite: false },
    },
    {
      id: 'dish_pos_cat_only',
      data: { name: 'Dine-In Foil Pack', price: 50, categoryId: 'cat_staff' },
    },
    {
      id: 'dish_remapped_to_web',
      data: {
        name: 'Signature Platter',
        price: 1850,
        categoryId: 'cat_staff',
        websiteCategoryId: 'cat_web_specials',
        showOnWebsite: true,
      },
    },
    {
      id: 'dish_hidden_in_empty_cat',
      data: { name: 'Counter Broth', price: 100, categoryId: 'cat_empty_pos', showOnWebsite: false },
    },
  ];

  const result = JSON.parse(JSON.stringify(ctx.buildWebsiteCatalog(categoryRecords, menuRecords)));
  assert.deepEqual(
    result.menuItems.map((m) => m.id),
    ['dish_public', 'dish_remapped_to_web']
  );

  // Signature Platter was remapped from POS_ONLY cat_staff into WEBSITE_ONLY cat_web_specials
  const remapped = result.menuItems.find((m) => m.id === 'dish_remapped_to_web');
  assert.equal(remapped.categoryId, 'cat_web_specials');
  assert.equal(remapped.posCategoryId, 'cat_staff');

  // Empty categories (cat_empty_pos) & POS_ONLY categories (cat_staff) are omitted from website tabs
  assert.deepEqual(
    result.categories.map((c) => c.id),
    ['ALL', 'cat_burgers', 'cat_web_specials']
  );

  // Firestore rules block ordering hidden POS-only items directly via API
  assert.equal(
    rulesText.includes("get(/databases/$(database)/documents/menu/$(items[0].id)).data.get('showOnWebsite', true) != false"),
    true
  );

  // AI Assistant menu fallback receives only visible website items under website category names
  const { buildLocalMenuFallback } = loadAiLogic();
  const aiResp = buildLocalMenuFallback('Chai or Zinger under 2000', result.menuItems, result.categories, [], 'DELIVERY');
  assert.equal(aiResp.recommendedItemIds.includes('dish_hidden'), false);
  assert.equal(aiResp.reply.includes('Secret Staff Chai'), false);
});

test('US-9 | TC-058: Admin banner uploader supports incremental multi-image selection and Spark-safe Firestore storage without Storage 402 dependency', () => {
  const {
    isStorageUrl,
    getSafeImageUrl: getAdminSafeImageUrl,
    mergeBannerFiles,
    removeBannerFileAt,
    getTargetBannerImageBudget,
    estimateBannerPayloadBytes,
    getFriendlyBannerError,
  } = loadAdminHelpers();

  const f1 = { name: 'deal-1.jpg', size: 120000, type: 'image/jpeg', lastModified: 1001 };
  const f2 = { name: 'deal-2.png', size: 180000, type: 'image/png', lastModified: 1002 };
  const f3 = { name: 'deal-3.webp', size: 220000, type: 'image/webp', lastModified: 1003 };
  const f4 = { name: 'deal-4.gif', size: 150000, type: 'image/gif', lastModified: 1004 };
  const f5 = { name: 'deal-5.jpg', size: 250000, type: 'image/jpeg', lastModified: 1005 };
  const f6 = { name: 'deal-6.jpg', size: 110000, type: 'image/jpeg', lastModified: 1006 };

  // Accumulate across separate file chooser picks: 1 + 2 + 2 = 5
  const pick1 = mergeBannerFiles([], [f1]);
  assert.equal(pick1.error, null);
  assert.equal(pick1.addedCount, 1);
  assert.equal(pick1.files.length, 1);

  const pick2 = mergeBannerFiles(pick1.files, [f2, f3]);
  assert.equal(pick2.error, null);
  assert.equal(pick2.addedCount, 2);
  assert.equal(pick2.files.length, 3);

  // Deduplicates identical file re-picks while keeping distinct new files
  const pick3WithDup = mergeBannerFiles(pick2.files, [f2, f4, f5]);
  assert.equal(pick3WithDup.error, null);
  assert.equal(pick3WithDup.skippedDuplicates, 1);
  assert.equal(pick3WithDup.addedCount, 2);
  assert.equal(pick3WithDup.files.length, 5);

  // Rejects >5 total without losing existing 5 files
  const overMax = mergeBannerFiles(pick3WithDup.files, [f6]);
  assert.ok(overMax.error);
  assert.equal(overMax.files.length, 5);

  // Rejects invalid MIME type and >5 MB without losing existing selections
  const badMime = mergeBannerFiles(pick2.files, [{ name: 'doc.pdf', size: 1000, type: 'application/pdf', lastModified: 2 }]);
  assert.ok(badMime.error);
  assert.equal(badMime.files.length, 3);

  const oversized = mergeBannerFiles(pick2.files, [{ name: 'huge.jpg', size: 6 * 1024 * 1024, type: 'image/jpeg', lastModified: 3 }]);
  assert.ok(oversized.error);
  assert.equal(oversized.files.length, 3);

  // Removal helper removes clicked index safely & ignores out-of-bounds
  const afterRemove = removeBannerFileAt(pick2.files, 1);
  assert.deepEqual(
    Array.from(afterRemove, (f) => f.name),
    ['deal-1.jpg', 'deal-3.webp']
  );
  assert.equal(removeBannerFileAt(pick2.files, 99).length, 3);
  assert.equal(removeBannerFileAt(pick2.files, -1).length, 3);

  // Compression budget & payload estimation keep 1..5 images safely under Firestore 1 MB limit
  for (const count of [1, 2, 3, 4, 5]) {
    const budget = getTargetBannerImageBudget(count);
    assert.equal(budget > 0 && budget <= 260 * 1024, true);
    assert.equal(budget * count <= 780 * 1024, true);
  }
  const fakePayloadBytes = estimateBannerPayloadBytes({
    imageUrls: Array.from({ length: 5 }, () => 'data:image/jpeg;base64,' + 'A'.repeat(140000)),
    title: 'Weekend Feast',
    description: 'Flat 20% off',
    link: '/menu',
    type: 'deal',
  });
  assert.equal(fakePayloadBytes < 900 * 1024, true);

  // Storage URL detection skips data: URLs while preserving cleanup for legacy Storage URLs
  assert.equal(isStorageUrl('https://firebasestorage.googleapis.com/v0/b/x/o/y.jpg'), true);
  assert.equal(isStorageUrl('gs://hungry-birds-3e16f/banners/b1/img.jpg'), true);
  assert.equal(isStorageUrl('data:image/jpeg;base64,/9j/4AAQ'), false);

  // Friendly error mapping
  assert.equal(getFriendlyBannerError({ code: 'permission-denied' }).includes('Permission denied'), true);
  assert.equal(getFriendlyBannerError({ code: 'resource-exhausted' }).includes('too large'), true);
  assert.equal(getFriendlyBannerError({ userMessage: 'Custom read failure' }), 'Custom read failure');
  assert.equal(getFriendlyBannerError(new Error('unknown')), 'Could not create banner. Please try again.');

  // Image URL sanitizer across both admin and storefront allows safe raster data URLs and blocks XSS payloads
  const { getSafeImageUrl: getStoreImageUrl } = loadAppLogic();
  for (const fn of [getAdminSafeImageUrl, getStoreImageUrl]) {
    assert.equal(fn('https://hungrybirds.pk/banner.jpg'), 'https://hungrybirds.pk/banner.jpg');
    assert.equal(fn('/assets/hero-feast.jpg'), '/assets/hero-feast.jpg');
    assert.equal(fn('data:image/jpeg;base64,/9j/4AAQSkZJRg=='), 'data:image/jpeg;base64,/9j/4AAQSkZJRg==');
    assert.equal(fn('javascript:alert(1)'), '');
    assert.equal(fn('data:text/html,<script>alert(1)</script>'), '');
    assert.equal(fn('data:image/svg+xml,<svg onload=alert(1)>'), '');
  }

  // DOM & bundle contracts in admin.html and adminwebsite.js
  const bannerInputTag = adminHtml.match(/<input\b[^>]*id="bannerImagesField"[^>]*>/)?.[0] || '';
  assert.equal(/\bmultiple\b/.test(bannerInputTag), true, '#bannerImagesField must allow multiple selection');
  assert.equal(/\brequired\b/.test(bannerInputTag), false, '#bannerImagesField must not block submit when files are accumulated in JS');
  assert.equal(adminHtml.includes('id="bannerImageCount"'), true);
  assert.equal(adminHtml.includes('id="clearBannerImagesBtn"'), true);
  const bannerLinkTag = adminHtml.match(/<input\b[^>]*id="bannerLinkField"[^>]*>/)?.[0] || '';
  assert.equal(/type="text"/.test(bannerLinkTag), true, '#bannerLinkField should accept relative /menu links without failing URL input validation');

  assert.equal(/\borange-\d{2,3}\b/.test(adminJs), false, 'adminwebsite.js should have zero leftover legacy orange-* utility classes');
  assert.equal(adminJs.includes('uploadBytes('), false, 'adminwebsite.js must not call Firebase Storage uploadBytes (fails with 402 on Spark tier)');
  assert.equal(adminJs.includes('compressImageForFirestore'), true);
  assert.equal(/urls\.filter\(isStorageUrl\)\.map\(url\s*=>\s*deleteObject\(ref\(storage,\s*url\)\)\)/.test(adminJs), true);

  // Full-bleed responsive widescreen banner contracts (storefront + HD upload compression)
  const renderBannerFn = extractFunctionSource(appJs, 'renderBannerCarousel');
  assert.equal(renderBannerFn.includes('w-24 h-24 sm:w-32 sm:h-32 md:w-40 md:h-40'), false, 'Banner slide must not constrain images into tiny square thumbnails');
  assert.equal(renderBannerFn.includes('banner-slide-bg'), true);
  assert.equal(renderBannerFn.includes('banner-slide-img'), true);
  assert.equal(renderBannerFn.includes('w-full h-full object-cover lg:w-auto lg:max-w-full lg:h-full lg:object-contain'), true);

  const bannerSlidesTag = indexHtml.match(/<div\b[^>]*id="bannerSlides"[^>]*>/)?.[0] || '';
  assert.equal(bannerSlidesTag.includes('aspect-[16/9]'), true, '#bannerSlides must use widescreen 16:9 ratio on mobile/tablet');
  assert.equal(bannerSlidesTag.includes('lg:h-[460px]'), true, '#bannerSlides must use 460px desktop banner height');
  assert.equal(indexHtml.includes('id="bannerFooterBar"'), true);
  assert.equal(indexHtml.includes('id="bannerCaptionMeta"'), true);

  const srcTailwind = readRepoFile('src/tailwind.css');
  assert.equal(srcTailwind.includes('#promoBannerContainer:not(.hidden) + header'), true);
  assert.equal(srcTailwind.includes('mask-image: linear-gradient'), true);

  const compressFn = extractFunctionSource(adminJs, 'compressImageForFirestore');
  assert.equal(compressFn.includes('[1280, 0.82]'), true, 'compressImageForFirestore should preserve up to 1280px HD width when budget permits');
});

test('US-PERF-1..3 | TC-059: Menu masks heavy base64 images on initial REST fetch, serves Edge-cached binary dish images via /api/menu-image, and optimizes static assets', async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const {
    isValidMenuDocId,
    isValidVersionToken,
    parseRasterDataUrl,
    isSafeExternalImageUrl,
    isHiddenMenuFields,
    extractRawImageFromFields,
  } = require('../api/_lib/menu-image.js');
  const { handleMenuImageRequest } = require('../api/menu-image.js');

  assert.equal(isValidMenuDocId('MENU_1788464649792'), true);
  assert.equal(isValidMenuDocId('../etc/passwd'), false);
  assert.equal(isValidMenuDocId(''), false);
  assert.equal(isValidVersionToken('20261201T234830Z'), true);
  assert.equal(isValidVersionToken('bad token?'), false);

  assert.equal(isSafeExternalImageUrl('https://cdn.example.com/burger.jpg'), 'https://cdn.example.com/burger.jpg');
  assert.equal(isSafeExternalImageUrl('http://insecure.example.com/a.jpg'), '');
  assert.equal(isSafeExternalImageUrl('javascript:alert(1)'), '');

  assert.equal(parseRasterDataUrl('data:image/svg+xml;base64,PHN2Zz4='), null);
  assert.equal(parseRasterDataUrl('data:text/html;base64,PGI+aGk8L2I+'), null);
  const sampleJpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
  const sampleDataUrl = `data:image/jpeg;base64,${sampleJpegBytes.toString('base64')}`;
  const parsedRaster = parseRasterDataUrl(sampleDataUrl);
  assert.equal(parsedRaster.contentType, 'image/jpeg');
  assert.equal(Buffer.compare(parsedRaster.buffer, sampleJpegBytes), 0);

  assert.equal(isHiddenMenuFields({ showOnWebsite: { booleanValue: false } }), true);
  assert.equal(isHiddenMenuFields({ showOnWebsite: { booleanValue: true } }), false);
  assert.equal(extractRawImageFromFields({ imageUrl: { stringValue: sampleDataUrl } }), sampleDataUrl);

  function createMockRes() {
    const out = { statusCode: 200, headers: {}, body: null };
    return {
      out,
      setHeader(k, v) {
        out.headers[k] = v;
      },
      status(code) {
        out.statusCode = code;
        return this;
      },
      send(body) {
        out.body = body;
        return out;
      },
      end(body) {
        if (body !== undefined) out.body = body;
        return out;
      },
      writeHead(code, hdrs) {
        out.statusCode = code;
        Object.assign(out.headers, hdrs || {});
      },
    };
  }

  // POST rejected with 405
  const postRes = createMockRes();
  await handleMenuImageRequest({ method: 'POST', url: '/api/menu-image?id=MENU_1' }, postRes);
  assert.equal(postRes.out.statusCode, 405);

  // Invalid ID rejected with 400 & no-store
  const badIdRes = createMockRes();
  await handleMenuImageRequest({ method: 'GET', url: '/api/menu-image?id=../bad' }, badIdRes);
  assert.equal(badIdRes.out.statusCode, 400);
  assert.equal(badIdRes.out.headers['Cache-Control'], 'no-store');

  // Invalid version rejected with 400
  const badVerRes = createMockRes();
  await handleMenuImageRequest({ method: 'GET', url: '/api/menu-image?id=MENU_1&v=bad%20ver' }, badVerRes);
  assert.equal(badVerRes.out.statusCode, 400);

  // Missing doc returns 404 with short public cache
  const notFoundRes = createMockRes();
  await handleMenuImageRequest(
    { method: 'GET', url: '/api/menu-image?id=MENU_MISSING' },
    notFoundRes,
    { fetchImpl: async () => ({ status: 404, ok: false }) }
  );
  assert.equal(notFoundRes.out.statusCode, 404);
  assert.equal(notFoundRes.out.headers['Cache-Control'], 'public, max-age=300, s-maxage=300');

  // Hidden POS-only doc returns 404
  const hiddenRes = createMockRes();
  await handleMenuImageRequest(
    { method: 'GET', url: '/api/menu-image?id=MENU_HIDDEN' },
    hiddenRes,
    {
      fetchImpl: async () => ({
        status: 200,
        ok: true,
        json: async () => ({
          fields: {
            showOnWebsite: { booleanValue: false },
            imageUrl: { stringValue: sampleDataUrl },
          },
        }),
      }),
    }
  );
  assert.equal(hiddenRes.out.statusCode, 404);

  // Unsafe SVG data URL rejected as 404
  const svgRes = createMockRes();
  await handleMenuImageRequest(
    { method: 'GET', url: '/api/menu-image?id=MENU_SVG' },
    svgRes,
    {
      fetchImpl: async () => ({
        status: 200,
        ok: true,
        json: async () => ({
          fields: {
            imageUrl: { stringValue: 'data:image/svg+xml;base64,PHN2Zy8+' },
          },
        }),
      }),
    }
  );
  assert.equal(svgRes.out.statusCode, 404);

  // Valid raster data URL returns binary 200 with ETag & Edge cache headers
  const okRes = createMockRes();
  await handleMenuImageRequest(
    { method: 'GET', url: '/api/menu-image?id=MENU_1&v=20261201', headers: {} },
    okRes,
    {
      fetchImpl: async () => ({
        status: 200,
        ok: true,
        json: async () => ({
          fields: {
            showOnWebsite: { booleanValue: true },
            imageUrl: { stringValue: sampleDataUrl },
          },
        }),
      }),
    }
  );
  assert.equal(okRes.out.statusCode, 200);
  assert.equal(okRes.out.headers['Content-Type'], 'image/jpeg');
  assert.equal(okRes.out.headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(okRes.out.headers['Cache-Control'].includes('s-maxage=86400'), true);
  assert.ok(okRes.out.headers.ETag);
  assert.equal(Buffer.isBuffer(okRes.out.body), true);
  assert.equal(Buffer.compare(okRes.out.body, sampleJpegBytes), 0);

  // Matching ETag returns 304 Not Modified
  const notModRes = createMockRes();
  await handleMenuImageRequest(
    { method: 'GET', url: '/api/menu-image?id=MENU_1', headers: { 'if-none-match': okRes.out.headers.ETag } },
    notModRes,
    {
      fetchImpl: async () => ({
        status: 200,
        ok: true,
        json: async () => ({ fields: { imageUrl: { stringValue: sampleDataUrl } } }),
      }),
    }
  );
  assert.equal(notModRes.out.statusCode, 304);

  // HEAD request returns 200 with empty body
  const headRes = createMockRes();
  await handleMenuImageRequest(
    { method: 'HEAD', url: '/api/menu-image?id=MENU_1', headers: {} },
    headRes,
    {
      fetchImpl: async () => ({
        status: 200,
        ok: true,
        json: async () => ({ fields: { imageUrl: { stringValue: sampleDataUrl } } }),
      }),
    }
  );
  assert.equal(headRes.out.statusCode, 200);
  assert.equal(headRes.out.body, null);

  // HTTPS Storage URL redirects cleanly
  const redirRes = createMockRes();
  await handleMenuImageRequest(
    { method: 'GET', url: '/api/menu-image?id=MENU_EXT', headers: {} },
    redirRes,
    {
      fetchImpl: async () => ({
        status: 200,
        ok: true,
        json: async () => ({ fields: { imageUrl: { stringValue: 'https://firebasestorage.googleapis.com/v0/b/x/o/y.jpg' } } }),
      }),
    }
  );
  assert.equal(redirRes.out.statusCode, 302);
  assert.equal(redirRes.out.headers.Location, 'https://firebasestorage.googleapis.com/v0/b/x/o/y.jpg');

  // Upstream failure returns 502 with no-store
  const errRes = createMockRes();
  await handleMenuImageRequest(
    { method: 'GET', url: '/api/menu-image?id=MENU_1', headers: {} },
    errRes,
    { fetchImpl: async () => { throw new Error('upstream timeout'); } }
  );
  assert.equal(errRes.out.statusCode, 502);
  assert.equal(errRes.out.headers['Cache-Control'], 'no-store');

  // App catalog mask excludes imageUrl/recipes & builds cache-busted /api/menu-image URLs
  const { buildMenuImageUrl } = loadAppLogic();
  assert.equal(buildMenuImageUrl('MENU_1', '2026-12-01T10:00Z'), '/api/menu-image?id=MENU_1&v=2026-12-01T10%3A00Z');
  assert.equal(buildMenuImageUrl(''), '');

  const maskMatch = appJs.match(/const MENU_TEXT_FIELD_MASK\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(maskMatch, 'MENU_TEXT_FIELD_MASK must exist in appwebsite.js');
  const maskBody = maskMatch[1];
  for (const requiredField of ['name', 'price', 'categoryId', 'websiteCategoryId', 'showOnWebsite', 'recipeId', 'updatedAt']) {
    assert.equal(maskBody.includes(`"${requiredField}"`), true, `MENU_TEXT_FIELD_MASK missing ${requiredField}`);
  }
  assert.equal(maskBody.includes('"imageUrl"'), false, 'MENU_TEXT_FIELD_MASK must exclude heavy base64 imageUrl');
  assert.equal(maskBody.includes('"recipes"'), false, 'MENU_TEXT_FIELD_MASK must exclude POS recipes array');
  assert.equal(appJs.includes('fetchCollectionViaRest("menu", 300, MENU_TEXT_FIELD_MASK)'), true);

  // Optimized assets & performance hints
  const logoStat = fs.statSync(path.join(ROOT, 'assets', 'logo.png'));
  const heroStat = fs.statSync(path.join(ROOT, 'assets', 'hero-feast.jpg'));
  assert.equal(logoStat.size < 80 * 1024, true, `assets/logo.png must be < 80 KB (got ${logoStat.size})`);
  assert.equal(heroStat.size < 160 * 1024, true, `assets/hero-feast.jpg must be < 160 KB (got ${heroStat.size})`);
  assert.equal(indexHtml.includes('rel="preconnect" href="https://firestore.googleapis.com"'), true);
  assert.equal(/<img[\s\S]*?src="assets\/hero-feast\.jpg"[\s\S]*?fetchpriority="high"/.test(indexHtml), true);

  const srcTailwind = readRepoFile('src/tailwind.css');
  assert.equal(srcTailwind.includes('content-visibility: auto'), true);
});
