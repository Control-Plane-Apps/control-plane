import { create } from "zustand";

// While a Summary page is open, the panel title becomes the way back. The
// page registers its back target here and the right panel header draws it in
// place of the "Summary" title.

export interface SummaryBack {
  /** The thread whose right panel shows the page. */
  readonly threadKey: string;
  readonly label: string;
  readonly onBack: () => void;
}

interface SummaryBackState {
  readonly back: SummaryBack | null;
  /**
   * The thread whose panel header shows Summary as its only title. Elsewhere
   * (Summary among other tabs) the page draws its own back row.
   */
  readonly titleThreadKey: string | null;
  readonly set: (back: SummaryBack | null) => void;
  readonly setTitleThreadKey: (threadKey: string | null) => void;
}

export const useSummaryBackStore = create<SummaryBackState>()((set) => ({
  back: null,
  titleThreadKey: null,
  set: (back) => set({ back }),
  setTitleThreadKey: (titleThreadKey) => set({ titleThreadKey }),
}));
