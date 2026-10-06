"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import {
  Download,
  Eye,
  EyeOff,
  Loader2,
  Save,
} from "lucide-react";
import {
  CATEGORY_LABELS,
  DEFAULT_TERMS,
  GST_QUICK_SLABS,
  type CategorySlug,
} from "@/lib/catalog";
import { computeTotals } from "@/lib/calc";
import {
  duplicateSubtree,
  getDescendantKeys,
  indentItem,
  insertChild,
  moveSubtreeRelativeTo,
  outdentItem,
  removeSubtree,
} from "@/lib/hierarchy";
import { amountToWords, formatINR, pdfFileName } from "@/lib/format";
import { cn } from "@/lib/utils";
import { createDocument, updateDocument } from "@/app/(app)/documents/actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, Label, Textarea } from "@/components/ui/misc";
import { LineItemsTable } from "./line-items-table";
import { PreviewPane } from "./preview-pane";
import type {
  DocType,
  DocumentDraft,
  EditorLineItem,
} from "@/lib/types";

const DRAFT_KEY = "steelman:new-document-draft";

function today() {
  return new Date().toISOString().slice(0, 10);
}

function freshKey(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2);
}

function newItem(
  category: CategorySlug,
  parentKey: string | null = null,
): EditorLineItem {
  return {
    key: freshKey(),
    parentKey,
    category,
    description: "",
    isOther: false,
    qty: "1",
    unit: "PCS",
    rate: "",
  };
}

export function DocumentEditor({
  mode = "create",
  documentId,
  initialDocType = "invoice",
  initialDraft,
  contact,
  descriptions,
  previewDocNumbers,
}: {
  mode?: "create" | "edit";
  documentId?: string;
  initialDocType?: DocType;
  initialDraft?: DocumentDraft;
  contact: { name: string; email: string; phone: string };
  descriptions?: Record<CategorySlug, string[]>;
  /** Previewed next numbers per type for unsaved documents (create mode). */
  previewDocNumbers?: Partial<Record<DocType, string>>;
}) {
  const router = useRouter();
  const isEdit = mode === "edit";
  // The number shown before saving; the final value is assigned on save.
  const previewNumberFor = (t: DocType) => previewDocNumbers?.[t] ?? "(auto)";
  const [defaultCategory, setDefaultCategory] =
    useState<CategorySlug>("fabrication");
  const [draft, setDraft] = useState<DocumentDraft>(
    () =>
      initialDraft ?? {
        docType: initialDocType,
        docNumber: previewNumberFor(initialDocType),
        docDate: today(),
        validityOrDueDate: "",
        customerName: "",
        customerGstin: "",
        customerPhone: "",
        customerAddress: "",
        items: [newItem("fabrication")],
        gstPercent: "",
        advancePayment: "",
        previousBalance: "",
        terms: DEFAULT_TERMS,
        contact,
      },
  );
  const [showPreview, setShowPreview] = useState(true);
  const [saving, setSaving] = useState(false);
  const [pdfLoading, setPdfLoading] = useState(false);
  const [savedAt, setSavedAt] = useState<string | null>(null);

  // Collapse the live preview by default on small screens (below Tailwind's lg).
  const previewDefaulted = useRef(false);
  useEffect(() => {
    if (previewDefaulted.current) return;
    previewDefaulted.current = true;
    if (!window.matchMedia("(min-width: 1024px)").matches) {
      setShowPreview(false);
    }
  }, []);

  // Clear any previously autosaved draft so a new document always starts fresh.
  useEffect(() => {
    if (isEdit) return;
    try {
      localStorage.removeItem(DRAFT_KEY);
    } catch {
      /* ignore */
    }
  }, [isEdit]);

  // Autosave every 2.5s when the draft changes (create mode only).
  // Protects against accidental tab-close; the draft is cleared on successful save.
  useEffect(() => {
    if (isEdit) return;
    const t = setTimeout(() => {
      try {
        localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
        setSavedAt(new Date().toLocaleTimeString());
      } catch {
        /* ignore */
      }
    }, 2500);
    return () => clearTimeout(t);
  }, [draft, isEdit]);

  const patch = useCallback((p: Partial<DocumentDraft>) => {
    setDraft((d) => ({ ...d, ...p }));
  }, []);

  const updateItem = useCallback(
    (key: string, p: Partial<EditorLineItem>) => {
      setDraft((d) => ({
        ...d,
        items: d.items.map((i) => (i.key === key ? { ...i, ...p } : i)),
      }));
    },
    [],
  );

  // "Add Item" always creates a new ROOT item at the end.
  const addItem = useCallback(() => {
    setDraft((d) => ({ ...d, items: [...d.items, newItem(defaultCategory)] }));
  }, [defaultCategory]);

  // "Add Sub Item" nests a new child under the given item (inherits its
  // category), placed after that parent's existing subtree.
  const addSubItem = useCallback((parentKey: string) => {
    setDraft((d) => {
      const parent = d.items.find((i) => i.key === parentKey);
      const child = newItem(parent?.category ?? defaultCategory, parentKey);
      return { ...d, items: insertChild(d.items, parentKey, child) };
    });
  }, [defaultCategory]);

  // Duplicates the item together with its entire subtree (new keys).
  const duplicateItem = useCallback((key: string) => {
    setDraft((d) => ({
      ...d,
      items: duplicateSubtree(d.items, key, freshKey),
    }));
  }, []);

  const deleteItem = useCallback(
    (key: string) => {
      const descendants = getDescendantKeys(draft.items, key);
      const target = draft.items.find((i) => i.key === key);
      // Deleting a parent removes its whole subtree — make that explicit.
      if (descendants.size > 0) {
        const label = target?.description?.trim() || "this item";
        const ok = window.confirm(
          `Delete "${label}" and its ${descendants.size} sub-item${
            descendants.size === 1 ? "" : "s"
          }?`,
        );
        if (!ok) return;
      }
      setDraft((d) => {
        const prev = d.items;
        const { items } = removeSubtree(d.items, key);
        // Never leave the editor with zero rows.
        const nextItems = items.length ? items : [newItem(defaultCategory)];
        toast(
          descendants.size > 0
            ? `Deleted ${descendants.size + 1} rows`
            : "Row deleted",
          {
            action: {
              label: "Undo",
              onClick: () =>
                setDraft((cur) => ({ ...cur, items: prev })),
            },
            duration: 5000,
          },
        );
        return { ...d, items: nextItems };
      });
    },
    [draft.items, defaultCategory],
  );

  // Drag-and-drop: move a subtree so it becomes a sibling of the drop target.
  const moveItem = useCallback((activeKey: string, overKey: string) => {
    setDraft((d) => ({
      ...d,
      items: moveSubtreeRelativeTo(d.items, activeKey, overKey),
    }));
  }, []);

  const indent = useCallback((key: string) => {
    setDraft((d) => ({ ...d, items: indentItem(d.items, key) }));
  }, []);

  const outdent = useCallback((key: string) => {
    setDraft((d) => ({ ...d, items: outdentItem(d.items, key) }));
  }, []);

  const totals = computeTotals(
    draft.items.map((i) => ({ qty: Number(i.qty), rate: Number(i.rate) })),
    draft.gstPercent === "" ? null : Number(draft.gstPercent),
  );

  const advance = Math.max(0, Number(draft.advancePayment) || 0);
  const previousBalance = Math.max(0, Number(draft.previousBalance) || 0);
  // Previous balance adds to what's owed; advance subtracts from it.
  const balanceDue = totals.grandTotal + previousBalance - advance;
  const hasSettlement = advance > 0 || previousBalance > 0;

  const isInvoice = draft.docType === "invoice";

  async function onSave() {
    setSaving(true);
    const res =
      isEdit && documentId
        ? await updateDocument(documentId, draft)
        : await createDocument(draft);
    setSaving(false);
    if (res.error) {
      toast.error(res.error);
      return;
    }
    if (!isEdit) localStorage.removeItem(DRAFT_KEY);
    toast.success(isEdit ? "Document updated" : `Saved ${res.docNumber}`);
    router.push(`/documents`);
    router.refresh();
  }

  async function onDownloadPdf() {
    setPdfLoading(true);
    try {
      const res = await fetch("/api/pdf", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin", // ensures auth cookies are sent on all hosts
        body: JSON.stringify(draft),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error || `PDF failed (${res.status})`);
      }
      const blob = await res.blob();
      const fileName = `${pdfFileName(draft)}.pdf`;

      // Reliable cross-browser programmatic download:
      // 1. Append the anchor to the DOM (required by Firefox/Safari).
      // 2. Defer revokeObjectURL so the browser has time to start the download.
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = fileName;
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      // Allow the browser to initiate the download before revoking.
      setTimeout(() => {
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
      }, 150);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not generate PDF",
      );
    } finally {
      setPdfLoading(false);
    }
  }

  // function onPrint() {
  //   const encoded =
  //     typeof window !== "undefined"
  //       ? btoa(unescape(encodeURIComponent(JSON.stringify(draft))))
  //           .replace(/\+/g, "-")
  //           .replace(/\//g, "_")
  //           .replace(/=+$/, "")
  //       : "";
  //   const w = window.open(`/print?d=${encoded}`, "_blank");
  //   if (w) {
  //     w.addEventListener("load", () => setTimeout(() => w.print(), 400));
  //   }
  // }

  return (
    <div className="space-y-4">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold">
            {isEdit
              ? `Edit ${draft.docNumber}`
              : `New ${isInvoice ? "Invoice" : "Quotation"}`}
          </h1>
          <p className="text-xs text-muted-foreground">
            {isEdit
              ? "Changes apply on save · number is preserved"
              : savedAt
                ? `Draft saved · ${savedAt}`
                : "Autosaving…"}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setShowPreview((s) => !s)}
          >
            {showPreview ? <EyeOff /> : <Eye />}
            {showPreview ? "Hide" : "Show"} preview
          </Button>
          {/* <Button
            variant="outline"
            size="sm"
            onClick={onPrint}
            className="gap-1.5"
          >
            <Printer className="size-4" /> Print
          </Button> */}
          <Button
            variant="outline"
            size="sm"
            onClick={onDownloadPdf}
            disabled={pdfLoading}
            className="gap-1.5"
          >
            {pdfLoading ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <Download className="size-4" />
            )}
            PDF
          </Button>
          <Button size="sm" onClick={onSave} disabled={saving} className="gap-1.5">
            {saving ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <Save className="size-4" />
            )}
            Save
          </Button>
        </div>
      </div>

      <div
        className={cn(
          "grid gap-4",
          showPreview ? "lg:grid-cols-[1fr_minmax(360px,42%)]" : "grid-cols-1",
        )}
      >
        {/* ---------------- Left: form ---------------- */}
        <div className="space-y-4">
          <Card className="p-4">
            <div className="flex flex-wrap items-center gap-6">
              <div className="space-y-1.5">
                <Label>Document Type</Label>
                <Segmented
                  value={draft.docType}
                  disabled={isEdit}
                  options={[
                    { value: "invoice", label: "Invoice" },
                    { value: "quotation", label: "Quotation" },
                  ]}
                  onChange={(v) => {
                    const t = v as DocType;
                    patch({ docType: t, docNumber: previewNumberFor(t) });
                  }}
                />
              </div>
              <div className="space-y-1.5">
                <Label>Default category for new rows</Label>
                <Segmented
                  value={defaultCategory}
                  options={[
                    { value: "fabrication", label: CATEGORY_LABELS.fabrication },
                    { value: "aluminium", label: CATEGORY_LABELS.aluminium },
                  ]}
                  onChange={(v) => setDefaultCategory(v as CategorySlug)}
                />
              </div>
            </div>

            <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Field label={isInvoice ? "Invoice No" : "Quotation No"}>
                <Input value={draft.docNumber} disabled />
              </Field>
              <Field label={isInvoice ? "Invoice Date" : "Date"}>
                <Input
                  type="date"
                  value={draft.docDate}
                  onChange={(e) => patch({ docDate: e.target.value })}
                />
              </Field>
              <Field label={isInvoice ? "Due Date" : "Quotation Validity"}>
                <Input
                  type="date"
                  value={draft.validityOrDueDate}
                  onChange={(e) =>
                    patch({ validityOrDueDate: e.target.value })
                  }
                />
              </Field>
              <Field label="Customer GSTIN">
                <Input
                  value={draft.customerGstin}
                  placeholder="URP if unregistered"
                  onChange={(e) => patch({ customerGstin: e.target.value })}
                />
              </Field>
              <Field
                label={isInvoice ? "Invoice For (Customer)" : "Quotation For (Customer)"}
                className="sm:col-span-2"
              >
                <Input
                  value={draft.customerName}
                  placeholder="Customer / company name"
                  onChange={(e) => patch({ customerName: e.target.value })}
                />
              </Field>
              <Field label="Customer Mobile No" className="sm:col-span-2">
                <Input
                  type="tel"
                  value={draft.customerPhone}
                  placeholder="e.g. +91 98765 43210"
                  onChange={(e) => patch({ customerPhone: e.target.value })}
                />
              </Field>
              <Field label="Customer Address" className="sm:col-span-2 lg:col-span-4">
                <Textarea
                  rows={2}
                  value={draft.customerAddress}
                  placeholder="Billing / shipping address"
                  onChange={(e) => patch({ customerAddress: e.target.value })}
                />
              </Field>
            </div>
          </Card>

          <LineItemsTable
            items={draft.items}
            descriptions={descriptions}
            onChange={updateItem}
            onDelete={deleteItem}
            onDuplicate={duplicateItem}
            onAdd={addItem}
            onAddSub={addSubItem}
            onMove={moveItem}
            onIndent={indent}
            onOutdent={outdent}
          />

          <div className="grid gap-4 md:grid-cols-2">
            <Card className="p-4">
              <Label>Terms &amp; Conditions</Label>
              <Textarea
                className="mt-1.5"
                rows={4}
                value={draft.terms}
                onChange={(e) => patch({ terms: e.target.value })}
              />
            </Card>

            <Card className="p-4">
              <Label>Totals</Label>
              <div className="mt-2 space-y-2 text-sm">
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Subtotal</span>
                  <span className="font-medium tabular-nums">
                    {formatINR(totals.subtotal)}
                  </span>
                </div>
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-muted-foreground">GST %</span>
                    <Input
                      type="number"
                      min={0}
                      max={28}
                      step="any"
                      placeholder="—"
                      className="h-8 w-24 text-right"
                      value={draft.gstPercent}
                      onChange={(e) => patch({ gstPercent: e.target.value })}
                    />
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {GST_QUICK_SLABS.map((s) => (
                      <button
                        key={s}
                        onClick={() => patch({ gstPercent: String(s) })}
                        className={cn(
                          "rounded-md border px-2 py-0.5 text-xs transition-colors",
                          Number(draft.gstPercent) === s
                            ? "border-primary bg-primary/10 text-primary"
                            : "border-border text-muted-foreground hover:bg-secondary",
                        )}
                      >
                        {s}%
                      </button>
                    ))}
                  </div>
                </div>
                {draft.gstPercent !== "" && Number(draft.gstPercent) > 0 && (
                  <div className="flex items-center justify-between">
                    <span className="text-muted-foreground">
                      GST Amount
                    </span>
                    <span className="font-medium tabular-nums">
                      {formatINR(totals.gstAmount)}
                    </span>
                  </div>
                )}
                <div className="flex items-center justify-between border-t border-border pt-2 text-base">
                  <span className="font-semibold">Grand Total</span>
                  <span className="font-bold tabular-nums text-primary">
                    {formatINR(totals.grandTotal)}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">
                    Previous Balance
                  </span>
                  <Input
                    type="number"
                    min={0}
                    step="any"
                    placeholder="0"
                    className="h-8 w-28 text-right"
                    value={draft.previousBalance}
                    onChange={(e) => patch({ previousBalance: e.target.value })}
                  />
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Advance Payment</span>
                  <Input
                    type="number"
                    min={0}
                    step="any"
                    placeholder="0"
                    className="h-8 w-28 text-right"
                    value={draft.advancePayment}
                    onChange={(e) => patch({ advancePayment: e.target.value })}
                  />
                </div>
                {hasSettlement && (
                  <div className="flex items-center justify-between border-t border-border pt-2 text-base">
                    <span className="font-semibold">Balance Due</span>
                    <span className="font-bold tabular-nums text-primary">
                      {formatINR(balanceDue)}
                    </span>
                  </div>
                )}
                <p className="text-xs italic text-muted-foreground">
                  {amountToWords(hasSettlement ? balanceDue : totals.grandTotal)}
                </p>
              </div>
            </Card>
          </div>
        </div>

        {/* ---------------- Right: live preview ---------------- */}
        {showPreview && (
          <div className="lg:sticky lg:top-20 lg:self-start">
            <Card className="overflow-hidden bg-muted/40 p-3">
              <div className="mb-2 flex items-center justify-between px-1">
                <span className="text-xs font-medium text-muted-foreground">
                  Live preview · A4
                </span>
              </div>
              <PreviewPane draft={draft} />
            </Card>
          </div>
        )}
      </div>
    </div>
  );
}

function Field({
  label,
  children,
  className,
}: {
  label: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("space-y-1.5", className)}>
      <Label>{label}</Label>
      {children}
    </div>
  );
}

function Segmented<T extends string>({
  value,
  options,
  onChange,
  disabled = false,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  disabled?: boolean;
}) {
  return (
    <div
      className={cn(
        "inline-flex rounded-lg border border-border bg-secondary/50 p-0.5",
        disabled && "opacity-60",
      )}
    >
      {options.map((o) => (
        <button
          key={o.value}
          disabled={disabled}
          onClick={() => onChange(o.value)}
          className={cn(
            "rounded-md px-4 py-1.5 text-sm font-medium transition-all duration-200",
            disabled && "cursor-not-allowed",
            value === o.value
              ? "bg-primary text-primary-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
