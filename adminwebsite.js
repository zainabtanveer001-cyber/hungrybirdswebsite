// ===== Firebase Initialization (same project as main site) =====
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-app.js";
import {
    getAuth,
    signInWithEmailAndPassword,
    sendPasswordResetEmail,
    onAuthStateChanged,
    signOut
} from "https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js";
import {
    initializeFirestore,
    collection,
    getDocs,
    getDoc,
    doc,
    setDoc,
    updateDoc,
    deleteDoc,
    query,
    where,
    orderBy,
    limit,
    serverTimestamp,
    onSnapshot
} from "https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js";
import {
    getStorage,
    ref,
    deleteObject
} from "https://www.gstatic.com/firebasejs/10.8.0/firebase-storage.js";
import { firebaseConfig } from "./firebase-config.js";

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = initializeFirestore(app, {
    experimentalAutoDetectLongPolling: true
});
const storage = getStorage(app);

// Keep this list synchronized with isAdmin() in firestore.rules
const ADMIN_EMAILS = [
    "owner@hungrybirds.com",
    "rehan@hungrybirds-pos.local"
];

const MAX_BANNER_FILES = 5;
const MAX_BANNER_BYTES = 5 * 1024 * 1024;
const MAX_BANNER_DOC_IMAGE_BYTES = 780 * 1024;
const MAX_BANNER_DOC_BYTES = 900 * 1024;
const MAX_SINGLE_BANNER_IMAGE_BYTES = 260 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const MAX_AI_FAQS = 15;

let selectedBannerFiles = [];
let bannerPreviewObjectUrls = [];

const $ = (id) => document.getElementById(id);

function escapeHTML(value) {
    return String(value ?? "").replace(/[&<>"']/g, (char) => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#039;"
    }[char]));
}

function formatDate(value) {
    if (!value) return "Date unavailable";

    const date = value.toDate ? value.toDate() : new Date(value);

    return Number.isNaN(date.getTime()) ? "Date unavailable" : date.toLocaleString();
}

function parseLocalEndOfDay(dateStr) {
    if (!dateStr) return null;
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    return new Date(year, month - 1, day, 23, 59, 59, 999);
}

function isValidBannerLink(url) {
    if (!url) return true;
    return /^https?:\/\//i.test(url) || url.startsWith("/");
}

function isStorageUrl(url) {
    return /^(?:https?:\/\/|gs:\/\/)/i.test(String(url ?? "").trim());
}

function getSafeImageUrl(url) {
    const trimmed = String(url ?? "").trim();
    if (!trimmed) return "";
    if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith("/")) {
        return trimmed;
    }
    if (/^data:image\/(?:jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(trimmed)) {
        return trimmed;
    }
    return "";
}

function mergeBannerFiles(
    existingFiles,
    incomingFiles,
    maxFiles = MAX_BANNER_FILES,
    maxBytes = MAX_BANNER_BYTES,
    allowedTypes = ALLOWED_IMAGE_TYPES
) {
    const current = Array.isArray(existingFiles) ? existingFiles.slice() : [];
    const incoming = Array.from(incomingFiles || []);
    if (!incoming.length) {
        return { files: current, addedCount: 0, skippedDuplicates: 0, error: null };
    }

    const seen = new Set(
        current.map((f) => `${f.name}::${f.size}::${f.lastModified ?? 0}`)
    );
    const accepted = [];
    let skippedDuplicates = 0;

    for (const file of incoming) {
        if (!file || !allowedTypes.has(file.type)) {
            return {
                files: current,
                addedCount: 0,
                skippedDuplicates: 0,
                error: `Unsupported image format: ${file?.name || "file"}. Use JPEG, PNG, WebP, or GIF.`
            };
        }
        if (file.size > maxBytes) {
            return {
                files: current,
                addedCount: 0,
                skippedDuplicates: 0,
                error: `${file.name} exceeds the 5 MB limit.`
            };
        }
        const key = `${file.name}::${file.size}::${file.lastModified ?? 0}`;
        if (seen.has(key)) {
            skippedDuplicates += 1;
            continue;
        }
        seen.add(key);
        accepted.push(file);
    }

    if (current.length + accepted.length > maxFiles) {
        return {
            files: current,
            addedCount: 0,
            skippedDuplicates,
            error: current.length >= maxFiles
                ? `You already selected ${maxFiles} images (the maximum). Remove one to add another.`
                : `You can upload at most ${maxFiles} images total (${current.length} already selected).`
        };
    }

    return {
        files: [...current, ...accepted],
        addedCount: accepted.length,
        skippedDuplicates,
        error: null
    };
}

function removeBannerFileAt(existingFiles, index) {
    const current = Array.isArray(existingFiles) ? existingFiles : [];
    if (!Number.isInteger(index) || index < 0 || index >= current.length) {
        return current.slice();
    }
    return current.filter((_, idx) => idx !== index);
}

function getTargetBannerImageBudget(
    fileCount,
    maxTotalBytes = MAX_BANNER_DOC_IMAGE_BYTES,
    maxSingleBytes = MAX_SINGLE_BANNER_IMAGE_BYTES
) {
    return Math.min(maxSingleBytes, Math.floor(maxTotalBytes / Math.max(1, Number(fileCount) || 1)));
}

function estimateBannerPayloadBytes(payload) {
    const serialized = JSON.stringify(payload ?? {});
    return typeof TextEncoder !== "undefined"
        ? new TextEncoder().encode(serialized).length
        : serialized.length;
}

function getFriendlyBannerError(error) {
    if (error?.userMessage) {
        return error.userMessage;
    }
    const code = error?.code || "";
    if (code === "permission-denied") {
        return "Permission denied. Please sign in with an authorized admin account.";
    }
    if (code === "resource-exhausted" || code === "invalid-argument") {
        return "Selected images are too large to save together. Try fewer or smaller images.";
    }
    if (code === "unavailable" || code === "deadline-exceeded") {
        return "Network error while saving banner. Check your connection and try again.";
    }
    return "Could not create banner. Please try again.";
}

function getFriendlyAuthError(error) {
    const code = error?.code || "";
    if (["auth/invalid-credential", "auth/wrong-password", "auth/user-not-found"].includes(code)) {
        return "Invalid email or password.";
    }
    if (code === "auth/invalid-email") {
        return "Please enter a valid email address.";
    }
    if (code === "auth/too-many-requests") {
        return "Too many attempts. Please wait a moment and try again.";
    }
    if (code === "auth/network-request-failed") {
        return "Network error. Check your connection and try again.";
    }
    return "Sign-in failed. Please try again.";
}

function showScreen(screen) {
    ["loginScreen", "deniedScreen", "adminPanel"].forEach(id => {
        $(id)?.classList.toggle("hidden", id !== screen);
    });
}

function setFormMessage(id, message, isError = true) {
    const el = $(id);

    if (!el) return;

    el.textContent = message;
    el.classList.remove("hidden", "text-red-500", "text-green-600");
    el.classList.add(isError ? "text-red-500" : "text-green-600");
}

function hideFormMessage(id) {
    const el = $(id);
    if (el) el.classList.add("hidden");
}

// ===== New Order Notification Sound =====
const newOrderSound = new Audio("mixkit-software-interface-start-2574.wav");
newOrderSound.preload = "auto";

let newOrderListener = null;
const seenOrderIds = new Set();

function cleanupNewOrderListener() {
    if (newOrderListener) {
        newOrderListener();
        newOrderListener = null;
    }
    seenOrderIds.clear();
}

function clearAdminTables() {
    ["customersTable", "ordersTable", "couponsTable", "bannersTable", "aiFaqsList"].forEach(id => {
        const el = $(id);
        if (el) el.innerHTML = "";
    });
    if ($("customersSummary")) $("customersSummary").textContent = "";
    if ($("ordersSummary")) $("ordersSummary").textContent = "";
    if ($("aiLastUpdated")) $("aiLastUpdated").textContent = "";
    ["aiHoursField", "aiDeliveryField", "aiFoodNotesField", "aiDealsField", "aiInstructionsField"].forEach(id => {
        if ($(id)) $(id).value = "";
    });
    clearSelectedBannerFiles();
}

function startNewOrderListener() {
    cleanupNewOrderListener();

    let initialSnapshotLoaded = false;
    const recentOrdersQuery = query(
        collection(db, "onlineOrders"),
        orderBy("createdAt", "desc"),
        limit(100)
    );

    newOrderListener = onSnapshot(
        recentOrdersQuery,
        (snapshot) => {
            if (!initialSnapshotLoaded) {
                snapshot.docs.forEach(d => seenOrderIds.add(d.id));
                initialSnapshotLoaded = true;
                return;
            }

            snapshot.docChanges().forEach(change => {
                if (
                    change.type === "added" &&
                    !seenOrderIds.has(change.doc.id)
                ) {
                    seenOrderIds.add(change.doc.id);
                    newOrderSound.currentTime = 0;
                    newOrderSound.play().catch(() => {
                        // Autoplay blocked until first user interaction — silently ignored
                    });
                }
            });
        },
        (error) => {
            console.error("New order listener error:", error);
        }
    );
}

// ===== Auth gating =====
onAuthStateChanged(auth, async (user) => {
    if (!user) {
        cleanupNewOrderListener();
        clearAdminTables();
        showScreen("loginScreen");
        return;
    }

    if (!ADMIN_EMAILS.includes(user.email)) {
        cleanupNewOrderListener();
        clearAdminTables();
        showScreen("deniedScreen");
        return;
    }

    showScreen("adminPanel");
    await Promise.all([loadCoupons(), loadCustomerData(), loadBanners(), loadAiKnowledge()]);
    startNewOrderListener();
});

$("adminLoginForm")?.addEventListener("submit", async (event) => {
    event.preventDefault();

    const email = $("adminEmail").value.trim();
    const password = $("adminPassword").value;
    const signInBtn = $("adminSignInBtn");

    hideFormMessage("adminLoginError");
    if (signInBtn) {
        signInBtn.disabled = true;
        signInBtn.textContent = "Signing In...";
    }

    try {
        await signInWithEmailAndPassword(auth, email, password);
        $("adminPassword").value = "";
    } catch (error) {
        console.error("Admin sign-in error:", error?.code || error);
        setFormMessage("adminLoginError", getFriendlyAuthError(error));
    } finally {
        if (signInBtn) {
            signInBtn.disabled = false;
            signInBtn.textContent = "Sign In";
        }
    }
});

$("adminForgotPasswordBtn")?.addEventListener("click", async () => {
    const email = $("adminEmail")?.value.trim();
    if (!email) {
        setFormMessage("adminLoginError", "Enter your admin email first to reset your password.");
        return;
    }
    try {
        await sendPasswordResetEmail(auth, email);
        setFormMessage("adminLoginError", "Password reset email sent if that account exists.", false);
    } catch (error) {
        console.error("Password reset error:", error?.code || error);
        setFormMessage("adminLoginError", getFriendlyAuthError(error));
    }
});

$("adminSignOutBtn")?.addEventListener("click", () => signOut(auth));
$("deniedSignOutBtn")?.addEventListener("click", () => signOut(auth));
$("refreshAdminDataBtn")?.addEventListener("click", () =>
    Promise.all([loadCoupons(), loadCustomerData(), loadBanners(), loadAiKnowledge()])
);

// ===== Customer and order listing =====
async function loadCustomerData() {
    const customersContainer = $("customersTable");
    const ordersContainer = $("ordersTable");

    if (!customersContainer || !ordersContainer) return;

    const loading = `<div class="text-center text-gray-500 py-6"><i class="fa-solid fa-spinner fa-spin"></i></div>`;
    customersContainer.innerHTML = loading;
    ordersContainer.innerHTML = loading;

    try {
        const [usersSnapshot, ordersSnapshot, couponsSnapshot] = await Promise.all([
            getDocs(query(collection(db, "users"), limit(200))),
            getDocs(query(collection(db, "onlineOrders"), orderBy("createdAt", "desc"), limit(100))),
            getDocs(query(collection(db, "coupons"), limit(200)))
        ]);

        const couponsByCustomer = new Map();
        couponsSnapshot.forEach((couponSnap) => {
            const coupon = couponSnap.data();

            if (coupon.assignedTo) {
                const assignedCoupons = couponsByCustomer.get(coupon.assignedTo) || [];
                assignedCoupons.push(coupon.code || couponSnap.id);
                couponsByCustomer.set(coupon.assignedTo, assignedCoupons);
            }
        });

        const customers = new Map(usersSnapshot.docs.map((userSnap) => [
            userSnap.id,
            { uid: userSnap.id, ...userSnap.data(), orders: [] }
        ]));

        const orders = ordersSnapshot.docs.map((orderSnap) => ({
            id: orderSnap.id,
            ...orderSnap.data()
        })).sort((first, second) => {
            const firstTime = first.createdAt?.toMillis?.() || 0;
            const secondTime = second.createdAt?.toMillis?.() || 0;
            return secondTime - firstTime;
        });

        orders.forEach((order) => {
            const uid = order.customerUid || "guest";

            if (!customers.has(uid)) {
                customers.set(uid, {
                    uid,
                    email: "No account email",
                    orders: []
                });
            }

            customers.get(uid).orders.push(order);
        });

        renderCustomers([...customers.values()], couponsByCustomer);
        renderOrders(orders);
    } catch (error) {
        console.error("Failed to load customer data:", error);
        customersContainer.innerHTML = `<p class="text-red-500 text-sm">Could not load customers. Check Firestore admin permissions.</p>`;
        ordersContainer.innerHTML = `<p class="text-red-500 text-sm">Could not load orders. Check Firestore admin permissions.</p>`;
    }
}

function renderCustomers(customers, couponsByCustomer) {
    const container = $("customersTable");
    const summary = $("customersSummary");

    if (!container) return;

    const sortedCustomers = customers.sort((first, second) => second.orders.length - first.orders.length);
    if (summary) summary.textContent = `${sortedCustomers.length} customer${sortedCustomers.length === 1 ? "" : "s"}`;

    if (!sortedCustomers.length) {
        container.innerHTML = `<p class="text-gray-500 text-sm">No customer records yet.</p>`;
        return;
    }

    container.innerHTML = sortedCustomers.map((customer) => {
        const latestOrder = customer.orders[0];
        const contact = latestOrder?.customer || {};
        const assignedCoupons = couponsByCustomer.get(customer.uid) || [];
        const usedCoupons = [...new Set(customer.orders.map((order) => order.couponCode).filter(Boolean))];

        return `
            <article class="border border-gray-100 rounded-2xl p-4">
                <div class="flex flex-col sm:flex-row sm:justify-between gap-3">
                    <div class="min-w-0">
                        <h3 class="font-bold text-gray-900">${escapeHTML(contact.name || customer.email || "Customer")}</h3>
                        <p class="text-sm text-gray-500 break-words">${escapeHTML(customer.email || "No account email")}</p>
                        <p class="text-sm text-gray-500">${escapeHTML(contact.phone || "No phone recorded")}${contact.address ? ` · ${escapeHTML(contact.address)}` : ""}</p>
                    </div>
                    <div class="sm:text-right text-sm shrink-0">
                        <p class="font-bold text-gray-900">${customer.orders.length} order${customer.orders.length === 1 ? "" : "s"}</p>
                        <p class="text-gray-500">${latestOrder ? `Last order: ${escapeHTML(formatDate(latestOrder.createdAt))}` : "No orders yet"}</p>
                    </div>
                </div>
                <div class="mt-3 text-xs text-gray-500">
                    Coupons used: <span class="font-semibold text-gray-700">${escapeHTML(usedCoupons.join(", ") || "None")}</span>
                    ${assignedCoupons.length ? ` · Assigned: <span class="font-semibold text-gray-700">${escapeHTML(assignedCoupons.join(", "))}</span>` : ""}
                </div>
            </article>
        `;
    }).join("");
}

function renderOrders(orders) {
    const container = $("ordersTable");
    const summary = $("ordersSummary");

    if (!container) return;
    if (summary) summary.textContent = `${orders.length} order${orders.length === 1 ? "" : "s"}`;

    if (!orders.length) {
        container.innerHTML = `<p class="text-gray-500 text-sm">No online orders yet.</p>`;
        return;
    }

    container.innerHTML = orders.map((order) => {
        const customer = order.customer || {};
        const items = (order.items || []).map((item) => `${item.name} x ${item.qty}`).join(", ");

        return `
            <article class="border border-gray-100 rounded-2xl p-4">
                <div class="flex flex-col sm:flex-row sm:justify-between gap-3">
                    <div class="min-w-0">
                        <div class="flex items-center gap-2 flex-wrap">
                            <h3 class="font-bold text-gray-900">${escapeHTML(customer.name || "Customer")}</h3>
                            <span class="text-xs font-bold uppercase text-brand-red">${escapeHTML(order.status || "Pending")}</span>
                        </div>
                        <p class="text-sm text-gray-500">${escapeHTML(formatDate(order.createdAt))} · ${escapeHTML(order.orderType || "Order")}</p>
                        <p class="text-sm text-gray-700 mt-2">${escapeHTML(items || "No items recorded")}</p>
                        <p class="text-xs text-gray-500 mt-1">${escapeHTML(customer.phone || "No phone")} ${customer.address ? `· ${escapeHTML(customer.address)}` : ""}</p>
                    </div>
                    <div class="sm:text-right shrink-0">
                        <p class="font-black text-gray-900">Rs. ${Number(order.total || 0).toLocaleString()}</p>
                        <p class="text-xs text-gray-500">Coupon: <span class="font-semibold">${escapeHTML(order.couponCode || "None")}</span></p>
                        ${Number(order.discountAmount || 0) > 0 ? `<p class="text-xs text-green-600">Saved Rs. ${Number(order.discountAmount).toLocaleString()}</p>` : ""}
                    </div>
                </div>
            </article>
        `;
    }).join("");
}

// ===== Coupon creation =====
async function resolveUidByEmail(email) {
    if (!email) return null;

    const snapshot = await getDocs(
        query(collection(db, "users"), where("email", "==", email), limit(1))
    );

    return snapshot.empty ? null : snapshot.docs[0].id;
}

$("couponForm")?.addEventListener("submit", async (event) => {
    event.preventDefault();

    const code = $("couponCodeField").value.trim().toUpperCase();
    const discountPercent = Number($("couponDiscountField").value);
    const type = $("couponTypeField").value;
    const assignedEmail = $("couponAssignedEmailField").value.trim();
    const maxUsesRaw = $("couponMaxUsesField").value;
    const expiryRaw = $("couponExpiryField").value;
    const submitBtn = $("couponSubmitBtn");

    if (!/^[A-Z0-9_-]{3,32}$/.test(code)) {
        setFormMessage("couponFormMessage", "Coupon code must be 3–32 characters (letters, numbers, - or _).");
        return;
    }

    if (!Number.isFinite(discountPercent) || discountPercent < 1 || discountPercent > 100) {
        setFormMessage("couponFormMessage", "Discount % must be between 1 and 100.");
        return;
    }

    if (type === "loyalty" && !assignedEmail) {
        setFormMessage("couponFormMessage", "Loyalty coupons require an assigned customer email.");
        return;
    }

    const maxUses = maxUsesRaw ? Number(maxUsesRaw) : null;
    if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1)) {
        setFormMessage("couponFormMessage", "Max uses must be a positive whole number.");
        return;
    }

    if (submitBtn) submitBtn.disabled = true;

    try {
        const existingCoupon = await getDoc(doc(db, "coupons", code));
        if (existingCoupon.exists()) {
            setFormMessage("couponFormMessage", `Coupon ${code} already exists.`);
            return;
        }

        let assignedTo = null;

        if (assignedEmail) {
            assignedTo = await resolveUidByEmail(assignedEmail);

            if (!assignedTo) {
                setFormMessage(
                    "couponFormMessage",
                    "No customer account found for that email (they must sign in at least once)."
                );
                return;
            }
        }

        await setDoc(doc(db, "coupons", code), {
            code,
            discountPercent,
            type,
            assignedTo,
            active: true,
            singleUse: type === "loyalty",
            used: false,
            usedCount: 0,
            maxUses: type === "promo" ? maxUses : null,
            expiresAt: parseLocalEndOfDay(expiryRaw),
            createdAt: serverTimestamp()
        });

        setFormMessage("couponFormMessage", `Coupon ${code} created.`, false);
        $("couponForm").reset();

        await loadCoupons();

    } catch (error) {
        console.error("Coupon creation error:", error);
        setFormMessage("couponFormMessage", "Could not create coupon.");
    } finally {
        if (submitBtn) submitBtn.disabled = false;
    }
});

// ===== Coupon listing =====
async function loadCoupons() {
    const container = $("couponsTable");

    if (!container) return;

    container.innerHTML = `<div class="text-center text-gray-500 py-6"><i class="fa-solid fa-spinner fa-spin"></i></div>`;

    try {
        const snapshot = await getDocs(query(collection(db, "coupons"), limit(200)));

        if (snapshot.empty) {
            container.innerHTML = `<p class="text-gray-500 text-sm">No coupons yet.</p>`;
            return;
        }

        container.innerHTML = snapshot.docs.map(docSnap => {
            const data = docSnap.data();
            const safeId = escapeHTML(docSnap.id);
            const safeCode = escapeHTML(data.code || docSnap.id);
            const safeType = escapeHTML(data.type || "promo");
            const safeDiscount = Number(data.discountPercent || 0);

            return `
                <div class="flex justify-between items-center border border-gray-100 rounded-2xl p-3">
                    <div>
                        <div class="font-bold">${safeCode} <span class="text-xs font-normal text-gray-500">(${safeType})</span></div>
                        <div class="text-sm text-gray-500">${safeDiscount}% off ${data.assignedTo ? "· assigned" : "· public"}</div>
                    </div>
                    <div class="flex items-center gap-2">
                        <button type="button" data-id="${safeId}" data-active="${Boolean(data.active)}" class="toggle-coupon text-xs px-3 py-1.5 rounded-full ${data.active ? "bg-green-100 text-green-700" : "bg-gray-100 text-gray-500"}">
                            ${data.active ? "Active" : "Inactive"}
                        </button>
                        <button type="button" data-id="${safeId}" aria-label="Delete coupon ${safeCode}" class="delete-coupon w-8 h-8 rounded-xl bg-red-50 text-red-500 hover:bg-red-100">
                            <i class="fa-solid fa-trash text-xs" aria-hidden="true"></i>
                        </button>
                    </div>
                </div>
            `;
        }).join("");

        container.querySelectorAll(".toggle-coupon").forEach(btn => {
            btn.addEventListener("click", async () => {
                const id = btn.dataset.id;
                const nowActive = btn.dataset.active === "true";
                try {
                    await updateDoc(doc(db, "coupons", id), { active: !nowActive });
                    await loadCoupons();
                } catch (error) {
                    console.error("Failed to toggle coupon:", error);
                    setFormMessage("couponFormMessage", "Could not update coupon status.");
                }
            });
        });

        container.querySelectorAll(".delete-coupon").forEach(btn => {
            btn.addEventListener("click", async () => {
                try {
                    await deleteDoc(doc(db, "coupons", btn.dataset.id));
                    await loadCoupons();
                } catch (error) {
                    console.error("Failed to delete coupon:", error);
                    setFormMessage("couponFormMessage", "Could not delete coupon.");
                }
            });
        });

    } catch (error) {
        console.error("Failed to load coupons:", error);
        container.innerHTML = `<p class="text-red-500 text-sm">Could not load coupons.</p>`;
    }
}

// ===== Adaptive Image Compression for Spark-Free Firestore Banners =====
async function compressImageForFirestore(file, targetBytes = MAX_SINGLE_BANNER_IMAGE_BYTES) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.readAsDataURL(file);
        reader.onload = (event) => {
            const img = new Image();
            img.src = event.target.result;
            img.onload = () => {
                if (!img.width || !img.height) {
                    const err = new Error("Empty image dimensions");
                    err.userMessage = `Could not read image "${file.name}". Please choose a valid image file.`;
                    reject(err);
                    return;
                }

                const canvas = document.createElement("canvas");
                const ctx = canvas.getContext("2d");
                if (!ctx) {
                    reject(new Error("Canvas 2D context unavailable"));
                    return;
                }

                const steps = [
                    [1280, 0.82],
                    [1120, 0.78],
                    [960, 0.76],
                    [840, 0.68],
                    [760, 0.6],
                    [640, 0.52],
                    [520, 0.44],
                    [420, 0.34],
                    [320, 0.25]
                ];

                let bestDataUrl = "";
                for (const [maxDim, quality] of steps) {
                    const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
                    const width = Math.max(1, Math.round(img.width * scale));
                    const height = Math.max(1, Math.round(img.height * scale));

                    canvas.width = width;
                    canvas.height = height;
                    ctx.fillStyle = "#ffffff";
                    ctx.fillRect(0, 0, width, height);
                    ctx.drawImage(img, 0, 0, width, height);

                    const compressedDataUrl = canvas.toDataURL("image/jpeg", quality);
                    bestDataUrl = compressedDataUrl;
                    if (compressedDataUrl.length <= targetBytes) {
                        resolve(compressedDataUrl);
                        return;
                    }
                }

                resolve(bestDataUrl);
            };
            img.onerror = () => {
                const err = new Error(`Image decode failed for ${file.name}`);
                err.userMessage = `Could not read image "${file.name}". Please choose a valid image file.`;
                reject(err);
            };
        };
        reader.onerror = () => {
            const err = new Error(`File read failed for ${file.name}`);
            err.userMessage = `Could not read image "${file.name}". Please try selecting it again.`;
            reject(err);
        };
    });
}

// ===== Multi-Image Accumulator & Preview Handlers =====
function revokeBannerPreviewUrls() {
    bannerPreviewObjectUrls.forEach((url) => URL.revokeObjectURL(url));
    bannerPreviewObjectUrls = [];
}

function clearSelectedBannerFiles() {
    selectedBannerFiles = [];
    if ($("bannerImagesField")) {
        $("bannerImagesField").value = "";
    }
    revokeBannerPreviewUrls();
    if ($("imagePreviewContainer")) {
        $("imagePreviewContainer").classList.add("hidden");
    }
    if ($("imagePreview")) {
        $("imagePreview").innerHTML = "";
    }
    if ($("bannerImageCount")) {
        $("bannerImageCount").textContent = `0 / ${MAX_BANNER_FILES} images selected`;
    }
}

function renderBannerPreviews() {
    const previewContainer = $("imagePreviewContainer");
    const preview = $("imagePreview");
    const countEl = $("bannerImageCount");

    if (!previewContainer || !preview) return;

    revokeBannerPreviewUrls();
    preview.innerHTML = "";

    if (countEl) {
        countEl.textContent = `${selectedBannerFiles.length} / ${MAX_BANNER_FILES} image${selectedBannerFiles.length === 1 ? "" : "s"} selected`;
    }

    if (!selectedBannerFiles.length) {
        previewContainer.classList.add("hidden");
        return;
    }

    previewContainer.classList.remove("hidden");

    selectedBannerFiles.forEach((file, index) => {
        const card = document.createElement("div");
        card.className = "relative bg-brand-cream/40 border border-brand-sand rounded-xl p-1.5";

        const img = document.createElement("img");
        const objectUrl = URL.createObjectURL(file);
        bannerPreviewObjectUrls.push(objectUrl);
        img.src = objectUrl;
        img.alt = `Banner preview ${index + 1}`;
        img.className = "w-full h-20 object-cover rounded-lg border border-brand-sand";

        const badge = document.createElement("span");
        badge.className = "absolute -top-2 -left-2 bg-brand-red text-white text-xs font-bold w-5 h-5 rounded-full flex items-center justify-center shadow";
        badge.textContent = String(index + 1);

        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "remove-banner-preview absolute -top-2 -right-2 bg-brand-espresso hover:bg-brand-red text-white text-xs w-5 h-5 rounded-full flex items-center justify-center shadow transition-colors";
        removeBtn.dataset.removeBannerIndex = String(index);
        removeBtn.setAttribute("aria-label", `Remove banner image ${index + 1}`);
        removeBtn.innerHTML = '<i class="fa-solid fa-xmark" aria-hidden="true"></i>';

        const nameLabel = document.createElement("p");
        nameLabel.className = "mt-1 text-[11px] text-brand-muted truncate";
        nameLabel.textContent = file.name;

        card.appendChild(img);
        card.appendChild(badge);
        card.appendChild(removeBtn);
        card.appendChild(nameLabel);
        preview.appendChild(card);
    });
}

$("bannerImagesField")?.addEventListener("change", (event) => {
    const incomingFiles = Array.from(event.target.files || []);
    event.target.value = "";
    if (!incomingFiles.length) return;

    const result = mergeBannerFiles(selectedBannerFiles, incomingFiles);
    if (result.error) {
        setFormMessage("bannerFormMessage", result.error);
        return;
    }

    selectedBannerFiles = result.files;
    if (result.addedCount === 0 && result.skippedDuplicates > 0) {
        setFormMessage("bannerFormMessage", "That image is already selected. Pick another image to add.", false);
    } else {
        hideFormMessage("bannerFormMessage");
    }
    renderBannerPreviews();
});

$("imagePreview")?.addEventListener("click", (event) => {
    const removeBtn = event.target.closest(".remove-banner-preview");
    if (!removeBtn) return;
    const index = Number(removeBtn.dataset.removeBannerIndex);
    selectedBannerFiles = removeBannerFileAt(selectedBannerFiles, index);
    hideFormMessage("bannerFormMessage");
    renderBannerPreviews();
});

$("clearBannerImagesBtn")?.addEventListener("click", () => {
    clearSelectedBannerFiles();
    hideFormMessage("bannerFormMessage");
});

// ===== Banner Management =====
async function loadBanners() {
    const container = $("bannersTable");

    if (!container) return;

    container.innerHTML = `<div class="text-center text-gray-500 py-6"><i class="fa-solid fa-spinner fa-spin"></i></div>`;

    try {
        const snapshot = await getDocs(query(collection(db, "banners"), limit(50)));

        if (snapshot.empty) {
            container.innerHTML = `<p class="text-gray-500 text-sm">No banners yet.</p>`;
            return;
        }

        const bannersById = new Map(
            snapshot.docs.map(docSnap => [docSnap.id, docSnap.data()])
        );

        container.innerHTML = snapshot.docs.map(docSnap => {
            const data = docSnap.data();
            const safeId = escapeHTML(docSnap.id);
            const safeTitle = escapeHTML(data.title || "Banner");
            const safeDescription = escapeHTML(data.description || "No description");
            const safeType = escapeHTML(data.type || "promo");
            const imageUrls = Array.isArray(data.imageUrls) ? data.imageUrls : [];
            const imageCount = imageUrls.length;
            const previewThumbs = imageUrls
                .slice(0, 3)
                .map(url => getSafeImageUrl(url))
                .filter(Boolean)
                .map((safeUrl, idx) => `<img src="${escapeHTML(safeUrl)}" alt="${safeTitle} ${idx + 1}" class="w-10 h-10 rounded-lg object-cover border border-brand-sand shrink-0">`)
                .join("");

            return `
                <div class="flex flex-col sm:flex-row justify-between items-start sm:items-center border border-gray-100 rounded-2xl p-3 gap-3">
                    <div class="flex items-center gap-3 flex-1 min-w-0">
                        ${previewThumbs ? `<div class="flex items-center gap-1.5 shrink-0">${previewThumbs}</div>` : ""}
                        <div class="min-w-0">
                            <div class="font-bold text-sm truncate">${safeTitle}</div>
                            <div class="text-xs text-gray-500 truncate">${safeDescription}</div>
                            <div class="text-xs text-gray-500 mt-1">${safeType} · ${imageCount} image${imageCount !== 1 ? 's' : ''}</div>
                        </div>
                    </div>
                    <div class="flex items-center gap-2 w-full sm:w-auto">
                        <button type="button" data-id="${safeId}" data-active="${Boolean(data.active)}" class="toggle-banner text-xs px-3 py-1.5 rounded-full ${data.active ? "bg-green-100 text-green-700" : "bg-gray-100 text-gray-500"} flex-1 sm:flex-none">
                            ${data.active ? "Active" : "Inactive"}
                        </button>
                        <button type="button" data-id="${safeId}" aria-label="Delete banner ${safeTitle}" class="delete-banner w-8 h-8 rounded-xl bg-red-50 text-red-500 hover:bg-red-100">
                            <i class="fa-solid fa-trash text-xs" aria-hidden="true"></i>
                        </button>
                    </div>
                </div>
            `;
        }).join("");

        container.querySelectorAll(".toggle-banner").forEach(btn => {
            btn.addEventListener("click", async () => {
                const id = btn.dataset.id;
                const nowActive = btn.dataset.active === "true";
                try {
                    await updateDoc(doc(db, "banners", id), { active: !nowActive });
                    await loadBanners();
                } catch (error) {
                    console.error("Failed to toggle banner:", error);
                    setFormMessage("bannerFormMessage", "Could not update banner status.");
                }
            });
        });

        container.querySelectorAll(".delete-banner").forEach(btn => {
            btn.addEventListener("click", async () => {
                const id = btn.dataset.id;
                const banner = bannersById.get(id);
                const urls = Array.isArray(banner?.imageUrls) ? banner.imageUrls : [];
                try {
                    await Promise.allSettled(
                        urls.filter(isStorageUrl).map(url => deleteObject(ref(storage, url)))
                    );
                    await deleteDoc(doc(db, "banners", id));
                    await loadBanners();
                } catch (error) {
                    console.error("Failed to delete banner:", error);
                    setFormMessage("bannerFormMessage", "Could not delete banner.");
                }
            });
        });

    } catch (error) {
        console.error("Failed to load banners:", error);
        container.innerHTML = `<p class="text-red-500 text-sm">Could not load banners.</p>`;
    }
}

$("bannerForm")?.addEventListener("submit", async (event) => {
    event.preventDefault();

    let files = selectedBannerFiles.slice();
    if (!files.length && $("bannerImagesField")?.files?.length) {
        const fallbackMerge = mergeBannerFiles([], Array.from($("bannerImagesField").files));
        if (fallbackMerge.error) {
            setFormMessage("bannerFormMessage", fallbackMerge.error);
            return;
        }
        files = fallbackMerge.files;
    }

    const title = $("bannerTitleField").value.trim();
    const description = $("bannerDescriptionField").value.trim();
    const link = $("bannerLinkField").value.trim();
    const type = $("bannerTypeField").value;
    const active = $("bannerActiveField").checked;
    const submitBtn = $("bannerSubmitBtn");

    if (!files.length || !title) {
        setFormMessage("bannerFormMessage", "At least one image and a title are required.");
        return;
    }

    if (files.length > MAX_BANNER_FILES) {
        setFormMessage("bannerFormMessage", `You can upload up to ${MAX_BANNER_FILES} images per banner.`);
        return;
    }

    for (const file of files) {
        if (!ALLOWED_IMAGE_TYPES.has(file.type) || file.size > MAX_BANNER_BYTES) {
            setFormMessage("bannerFormMessage", "Each file must be a JPEG, PNG, WebP, or GIF under 5 MB.");
            return;
        }
    }

    if (!isValidBannerLink(link)) {
        setFormMessage("bannerFormMessage", "Banner link must start with https://, http://, or /.");
        return;
    }

    submitBtn.disabled = true;

    try {
        const bannerId = `banner_${Date.now()}`;
        const perImageBudget = getTargetBannerImageBudget(files.length);

        const imageUrls = [];
        for (let i = 0; i < files.length; i++) {
            submitBtn.innerHTML = `<i class="fa-solid fa-spinner fa-spin mr-2"></i> Processing ${i + 1} / ${files.length}...`;
            const dataUrl = await compressImageForFirestore(files[i], perImageBudget);
            imageUrls.push(dataUrl);
        }

        const payload = {
            imageUrls,
            title,
            description,
            link,
            type,
            active,
            order: 0
        };

        if (estimateBannerPayloadBytes(payload) > MAX_BANNER_DOC_BYTES) {
            const sizeError = new Error("Banner document exceeds safe Firestore payload cap");
            sizeError.userMessage = "Selected images are too large to save together. Try fewer or smaller images.";
            throw sizeError;
        }

        submitBtn.innerHTML = `<i class="fa-solid fa-spinner fa-spin mr-2"></i> Saving banner...`;
        await setDoc(doc(db, "banners", bannerId), {
            ...payload,
            createdAt: serverTimestamp()
        });

        setFormMessage(
            "bannerFormMessage",
            `Banner created with ${imageUrls.length} image${imageUrls.length === 1 ? "" : "s"}.`,
            false
        );
        $("bannerForm").reset();
        clearSelectedBannerFiles();

        await loadBanners();

    } catch (error) {
        console.error("Banner creation error:", error);
        setFormMessage("bannerFormMessage", getFriendlyBannerError(error));
    } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = "Create Banner";
    }
});

// ===== Admin Section Tabs =====
const ADMIN_TAB_PANELS = {
    orders: "adminTabOrders",
    marketing: "adminTabMarketing",
    ai: "adminTabAi"
};

function switchAdminTab(tabKey) {
    const activeKey = ADMIN_TAB_PANELS[tabKey] ? tabKey : "orders";
    document.querySelectorAll("[data-admin-tab]").forEach((btn) => {
        const isActive = btn.dataset.adminTab === activeKey;
        btn.setAttribute("aria-selected", String(isActive));
        btn.classList.toggle("bg-gray-900", isActive);
        btn.classList.toggle("text-white", isActive);
        btn.classList.toggle("bg-white", !isActive);
        btn.classList.toggle("text-gray-600", !isActive);
        btn.classList.toggle("border", !isActive);
        btn.classList.toggle("border-gray-200", !isActive);
    });

    Object.entries(ADMIN_TAB_PANELS).forEach(([key, panelId]) => {
        $(panelId)?.classList.toggle("hidden", key !== activeKey);
    });
}

document.querySelectorAll("[data-admin-tab]").forEach((btn) => {
    btn.addEventListener("click", () => switchAdminTab(btn.dataset.adminTab));
});

// ===== AI Assistant Training (/aiConfig/knowledge) =====
function createAiFaqRow(faq = { question: "", answer: "" }) {
    const row = document.createElement("div");
    row.className = "ai-faq-row grid gap-2 sm:grid-cols-[1fr,1fr,auto] items-start border border-gray-100 rounded-2xl p-3 bg-gray-50/70";

    const qInput = document.createElement("input");
    qInput.type = "text";
    qInput.maxLength = 160;
    qInput.placeholder = "Customer question (e.g. Is parking available?)";
    qInput.setAttribute("aria-label", "FAQ Question");
    qInput.className = "ai-faq-question w-full px-3.5 py-2.5 rounded-xl border border-gray-200 bg-white text-sm outline-none focus:ring-4 focus:ring-brand-red/15";
    qInput.value = String(faq?.question ?? "");

    const aInput = document.createElement("input");
    aInput.type = "text";
    aInput.maxLength = 350;
    aInput.placeholder = "Exact answer AI should give";
    aInput.setAttribute("aria-label", "FAQ Answer");
    aInput.className = "ai-faq-answer w-full px-3.5 py-2.5 rounded-xl border border-gray-200 bg-white text-sm outline-none focus:ring-4 focus:ring-brand-red/15";
    aInput.value = String(faq?.answer ?? "");

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "remove-ai-faq w-9 h-10 rounded-xl bg-red-50 text-red-500 hover:bg-red-100 transition-colors";
    removeBtn.setAttribute("aria-label", "Remove Q&A");
    removeBtn.innerHTML = '<i class="fa-solid fa-trash text-xs" aria-hidden="true"></i>';
    removeBtn.addEventListener("click", () => row.remove());

    row.appendChild(qInput);
    row.appendChild(aInput);
    row.appendChild(removeBtn);
    return row;
}

function renderAiFaqRows(faqs = []) {
    const list = $("aiFaqsList");
    if (!list) return;
    list.innerHTML = "";
    const items = Array.isArray(faqs) ? faqs.slice(0, MAX_AI_FAQS) : [];
    items.forEach((faq) => list.appendChild(createAiFaqRow(faq)));
}

$("addAiFaqBtn")?.addEventListener("click", () => {
    const list = $("aiFaqsList");
    if (!list) return;
    hideFormMessage("aiTrainingMessage");
    if (list.querySelectorAll(".ai-faq-row").length >= MAX_AI_FAQS) {
        setFormMessage("aiTrainingMessage", `Maximum ${MAX_AI_FAQS} custom Q&A pairs reached.`);
        return;
    }
    const row = createAiFaqRow();
    list.appendChild(row);
    row.querySelector(".ai-faq-question")?.focus();
});

async function loadAiKnowledge() {
    const form = $("aiTrainingForm");
    if (!form) return;

    try {
        const snap = await getDoc(doc(db, "aiConfig", "knowledge"));
        if (!snap.exists()) {
            if ($("aiLastUpdated")) $("aiLastUpdated").textContent = "Not configured yet";
            renderAiFaqRows([]);
            return;
        }

        const data = snap.data() || {};
        if ($("aiHoursField")) $("aiHoursField").value = String(data.openingHours || "");
        if ($("aiDeliveryField")) $("aiDeliveryField").value = String(data.deliveryInfo || "");
        if ($("aiFoodNotesField")) $("aiFoodNotesField").value = String(data.foodNotes || "");
        if ($("aiDealsField")) $("aiDealsField").value = String(data.dealsAndUpsells || "");
        if ($("aiInstructionsField")) $("aiInstructionsField").value = String(data.customInstructions || "");
        renderAiFaqRows(data.faqs);

        if ($("aiLastUpdated")) {
            $("aiLastUpdated").textContent = data.updatedAt
                ? `Last saved ${formatDate(data.updatedAt)}`
                : "Saved";
        }
    } catch (error) {
        console.error("Failed to load AI training knowledge:", error);
        if (error?.code === "permission-denied") {
            setFormMessage(
                "aiTrainingMessage",
                "Firestore /aiConfig rule not published yet. Publish the updated firestore.rules to Firebase Console first."
            );
        }
    }
}

$("aiTrainingForm")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const saveBtn = $("saveAiTrainingBtn");
    hideFormMessage("aiTrainingMessage");

    const faqs = Array.from(document.querySelectorAll("#aiFaqsList .ai-faq-row"))
        .slice(0, MAX_AI_FAQS)
        .map((row) => ({
            question: row.querySelector(".ai-faq-question")?.value.trim().slice(0, 160) || "",
            answer: row.querySelector(".ai-faq-answer")?.value.trim().slice(0, 350) || ""
        }))
        .filter((item) => item.question && item.answer);

    const payload = {
        openingHours: ($("aiHoursField")?.value || "").trim().slice(0, 240),
        deliveryInfo: ($("aiDeliveryField")?.value || "").trim().slice(0, 400),
        foodNotes: ($("aiFoodNotesField")?.value || "").trim().slice(0, 500),
        dealsAndUpsells: ($("aiDealsField")?.value || "").trim().slice(0, 500),
        customInstructions: ($("aiInstructionsField")?.value || "").trim().slice(0, 1000),
        faqs,
        updatedAt: serverTimestamp(),
        updatedBy: auth.currentUser?.email || ""
    };

    if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.innerHTML = `<i class="fa-solid fa-spinner fa-spin mr-2"></i> Saving...`;
    }

    try {
        await setDoc(doc(db, "aiConfig", "knowledge"), payload);
        if ($("aiLastUpdated")) $("aiLastUpdated").textContent = `Last saved ${formatDate(new Date())}`;
        renderAiFaqRows(faqs);
        setFormMessage("aiTrainingMessage", "AI training saved! Live customers will receive these updates immediately.", false);
    } catch (error) {
        console.error("Failed to save AI training knowledge:", error);
        setFormMessage(
            "aiTrainingMessage",
            error?.code === "permission-denied"
                ? "Permission denied: publish the /aiConfig rule from firestore.rules to Firebase Console first."
                : "Could not save AI training. Please try again."
        );
    } finally {
        if (saveBtn) {
            saveBtn.disabled = false;
            saveBtn.textContent = "Save AI Training";
        }
    }
});
