import { supabase } from "../services/supabase";

export const PRODUCT_AVAILABILITY_KEY = "yakinhome_product_availability";
export const PRODUCT_AVAILABILITY_EVENT = "yakinhome-product-availability-updated";

export type ProductAvailabilityMap = Record<number, boolean>;

type ProductAvailabilityRow = {
  product_id: number;
  available: boolean;
};

let inMemoryAvailability: ProductAvailabilityMap | null = null;
let isAvailabilityChannelSubscribed = false;
let pendingAvailabilityBroadcast = false;

// ── BUS DE COMUNICAÇÃO LOCAL INSTANTÂNEA ENTRE ABAS ──
const localAvailabilityBroadcast =
  typeof window !== "undefined" && "BroadcastChannel" in window
    ? new BroadcastChannel("yakinhome_availability_bus")
    : null;

if (localAvailabilityBroadcast) {
  localAvailabilityBroadcast.onmessage = (event) => {
    if (event.data?.availability) {
      const next = event.data.availability as ProductAvailabilityMap;
      inMemoryAvailability = next;
      if (typeof window !== "undefined") {
        try {
          window.localStorage.setItem(PRODUCT_AVAILABILITY_KEY, JSON.stringify(next));
        } catch {
          // ignore
        }
      }
      notifyProductAvailabilityUpdated(next);
      notifyAvailabilitySubscribers();
    }
  };
}

const availabilitySubscribers = new Set<() => void>();
let globalAvailabilityChannel: ReturnType<typeof supabase.channel> | null = null;

function notifyAvailabilitySubscribers() {
  availabilitySubscribers.forEach((cb) => {
    try {
      cb();
    } catch (e) {
      console.error(e);
    }
  });
}

function notifyProductAvailabilityUpdated(availability?: ProductAvailabilityMap) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(PRODUCT_AVAILABILITY_EVENT, { detail: availability }));
}

export function getProductAvailability(): ProductAvailabilityMap {
  if (inMemoryAvailability) return inMemoryAvailability;
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(PRODUCT_AVAILABILITY_KEY);
    const parsed = raw ? (JSON.parse(raw) as ProductAvailabilityMap) : {};
    inMemoryAvailability = parsed;
    return parsed;
  } catch {
    return {};
  }
}

function saveLocalProductAvailability(availability: ProductAvailabilityMap, broadcastAcrossTabs = true) {
  inMemoryAvailability = availability;
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(PRODUCT_AVAILABILITY_KEY, JSON.stringify(availability));
  } catch {
    // ignore
  }
  notifyProductAvailabilityUpdated(availability);
  if (broadcastAcrossTabs && localAvailabilityBroadcast) {
    try {
      localAvailabilityBroadcast.postMessage({ availability });
    } catch {
      // ignore
    }
  }
}

function rowsToAvailability(rows: ProductAvailabilityRow[]): ProductAvailabilityMap {
  return rows.reduce<ProductAvailabilityMap>((acc, row) => {
    acc[row.product_id] = row.available;
    return acc;
  }, {});
}

export async function fetchProductAvailability(): Promise<ProductAvailabilityMap> {
  try {
    const { data, error } = await supabase
      .from("product_availability")
      .select("product_id, available");

    if (error) throw error;

    const availability = rowsToAvailability(data ?? []);
    saveLocalProductAvailability(availability, false);
    return availability;
  } catch (error) {
    console.warn("Nao foi possivel carregar estoque do Supabase.", error);
    return inMemoryAvailability ?? getProductAvailability();
  }
}

function sendAvailabilityBroadcastSignal(next: ProductAvailabilityMap) {
  if (!globalAvailabilityChannel) return;
  if (!isAvailabilityChannelSubscribed) {
    pendingAvailabilityBroadcast = true;
    return;
  }
  globalAvailabilityChannel
    .send({
      type: "broadcast",
      event: "availability-updated",
      payload: { next, timestamp: Date.now() },
    })
    .catch(() => {});
}

export async function setProductsAvailabilityBatch(
  updates: Record<number, boolean>
): Promise<ProductAvailabilityMap> {
  const entries = Object.entries(updates);
  const current = getProductAvailability();
  if (entries.length === 0) return current;

  const next: ProductAvailabilityMap = { ...current };
  const nowIso = new Date().toISOString();
  const rows = entries.map(([idStr, available]) => {
    const product_id = Number(idStr);
    next[product_id] = available;
    return { product_id, available, updated_at: nowIso };
  });

  saveLocalProductAvailability(next);
  notifyAvailabilitySubscribers();

  try {
    const { error } = await supabase
      .from("product_availability")
      .upsert(rows, { onConflict: "product_id" });

    if (error) throw error;
  } catch (error) {
    console.warn("Nao foi possivel salvar estoque em lote no Supabase.", error);
  }

  try {
    ensureAvailabilityChannel();
    sendAvailabilityBroadcastSignal(next);
  } catch {
    // ignore
  }

  return next;
}

export async function setProductAvailability(
  productId: number,
  available: boolean
): Promise<ProductAvailabilityMap> {
  return setProductsAvailabilityBatch({ [productId]: available });
}

function ensureAvailabilityChannel() {
  if (typeof window === "undefined" || globalAvailabilityChannel) return;

  try {
    globalAvailabilityChannel = supabase
      .channel("product-availability-bus", {
        config: { broadcast: { self: false } },
      })
      .on("broadcast", { event: "availability-updated" }, async (payload: { payload?: { next?: ProductAvailabilityMap } }) => {
        if (payload?.payload?.next) {
          saveLocalProductAvailability(payload.payload.next, false);
        } else {
          await fetchProductAvailability();
        }
        notifyAvailabilitySubscribers();
      })
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "product_availability" },
        async () => {
          await fetchProductAvailability();
          notifyAvailabilitySubscribers();
        }
      )
      .subscribe((status) => {
        isAvailabilityChannelSubscribed = status === "SUBSCRIBED";
        if (status === "SUBSCRIBED" && pendingAvailabilityBroadcast) {
          pendingAvailabilityBroadcast = false;
          sendAvailabilityBroadcastSignal(getProductAvailability());
        }
      });
  } catch (err) {
    console.warn("Nao foi possivel conectar canal de estoque:", err);
  }
}

export function subscribeProductAvailability(onChange: () => void) {
  availabilitySubscribers.add(onChange);
  ensureAvailabilityChannel();

  return () => {
    availabilitySubscribers.delete(onChange);
    if (availabilitySubscribers.size === 0 && globalAvailabilityChannel) {
      try {
        supabase.removeChannel(globalAvailabilityChannel);
      } catch {
        // ignore
      }
      globalAvailabilityChannel = null;
      isAvailabilityChannelSubscribed = false;
      pendingAvailabilityBroadcast = false;
    }
  };
}
