import { getStore } from "@netlify/blobs";

export const DEFAULT_STORE_NAME = "contact-acknowledgment";

export function createNetlifyBlobStore(storeName = DEFAULT_STORE_NAME) {
  const store = getStore({ name: storeName, consistency: "strong" });
  return {
    async getWithMetadata(key) {
      return store.getWithMetadata(key, { type: "json", consistency: "strong" });
    },
    async setJSON(key, value, options = {}) {
      return store.setJSON(key, value, options);
    },
  };
}
