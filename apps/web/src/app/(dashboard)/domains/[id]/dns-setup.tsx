"use client";

import { useMutation } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { CopyBlock } from "@/components/copy-chip";
import { Modal } from "@/components/modal";
import { ConfirmKeycap, ModalFooter } from "@/components/modal-footer";
import { BtnSpinner } from "@/components/spinner";
import { toast } from "@/components/toast";
import { useTRPC } from "@/lib/trpc";
import { trpcErrorCode } from "@/lib/trpc-error";

const tones = { create: "success", keep: "neutral", conflict: "danger" };

export function DnsSetup({ id, onCheck }: { id: string; onCheck: () => void }) {
  const t = useTranslations("domains.detail.dnsSetup");
  const common = useTranslations("common");
  const trpc = useTRPC();
  const [open, setOpen] = useState(false);
  const preview = useMutation(trpc.domains.previewDns.mutationOptions());
  const apply = useMutation(
    trpc.domains.applyDns.mutationOptions({
      onSuccess(result) {
        onCheck();
        if (result.complete) {
          setOpen(false);
          toast(t("success"));
        }
      },
    }),
  );
  const plan = preview.data;
  const count = plan?.records.filter((row) => row.action === "create").length ?? 0;
  const conflict = plan?.records.some((row) => row.action === "conflict");
  const failed = preview.isError || apply.isError || apply.data?.complete === false;
  const retry = failed || conflict;
  const busy = preview.isPending || apply.isPending;
  function refresh() {
    setOpen(true);
    if (busy) return;
    apply.reset();
    preview.mutate({ id });
  }
  function confirm() {
    if (busy) return;
    if (retry) refresh();
    else if (count && plan) apply.mutate({ id, revision: plan.revision });
  }
  return (
    <>
      <button type="button" className="ms-btn ms-btn-primary" onClick={refresh}>
        <BtnSpinner on={preview.isPending} />
        {t("button")}
      </button>
      <Modal
        open={open}
        onClose={() => {
          if (!apply.isPending) setOpen(false);
        }}
        onConfirm={confirm}
        title={t("title")}
      >
        {preview.isPending && <p role="status">{t("loading")}</p>}
        {plan && !failed && (
          <>
            <p style={{ margin: "6px 0 18px", color: "var(--ms-muted)", lineHeight: 1.5 }}>
              {t("description", { provider: plan.provider, zone: plan.zone })}
            </p>
            {plan.records.map((row) => (
              <div
                key={`${row.type}:${row.name}`}
                style={{
                  padding: "13px 0",
                  borderTop: "1px solid var(--ms-line)",
                  fontSize: "var(--ms-fs-ui)",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 12,
                  }}
                >
                  <strong>
                    {t(
                      row.group === "verification"
                        ? "dkim"
                        : row.group === "dmarc"
                          ? "dmarc"
                          : row.type === "MX"
                            ? "mailFrom"
                            : "spf",
                    )}{" "}
                    · {row.type}
                  </strong>
                  <span className={`ms-badge ms-badge-${tones[row.action]}`}>{t(row.action)}</span>
                </div>
                <div className="ms-mono" style={{ color: "var(--ms-muted)", marginTop: 4 }}>
                  {row.group === "dmarc" && plan.dmarc.status === "found"
                    ? plan.dmarc.name
                    : row.name}
                </div>
                {row.group === "dmarc" &&
                  plan.dmarc.status === "found" &&
                  plan.dmarc.name !== row.name && (
                    <div style={{ marginTop: 6 }}>
                      {t("inherited", { policy: plan.dmarc.policy })}
                    </div>
                  )}
                {row.group === "dmarc" && plan.dmarc.status === "unknown" && (
                  <div>{t("unknown")}</div>
                )}
                {row.action === "create" && (
                  <details style={{ marginTop: 6 }}>
                    <summary style={{ cursor: "pointer" }}>{t("value")}</summary>
                    <CopyBlock value={row.priority ? `${row.priority} ${row.value}` : row.value} />
                  </details>
                )}
              </div>
            ))}
            {conflict && (
              <p role="alert" style={{ color: "var(--ms-danger)" }}>
                {t("blocked")}
              </p>
            )}
            {!conflict && count === 0 && <p>{t("nothing")}</p>}
          </>
        )}
        {failed && (
          <p role="alert">
            {t(
              preview.isError
                ? "readError"
                : trpcErrorCode(apply.error) === "CONFLICT"
                  ? "changed"
                  : "writeError",
            )}
          </p>
        )}
        <ModalFooter>
          {apply.isPending ? (
            <span role="status">
              <BtnSpinner on /> {t("saving")}
            </span>
          ) : (
            <>
              <button
                type="button"
                className="ms-btn ms-btn-secondary"
                onClick={() => setOpen(false)}
              >
                {common("close")}
              </button>
              {(retry || count > 0) && (
                <button type="button" className="ms-btn ms-btn-primary" onClick={confirm}>
                  {retry ? t("refresh") : t("apply", { count })} <ConfirmKeycap />
                </button>
              )}
            </>
          )}
        </ModalFooter>
      </Modal>
    </>
  );
}
