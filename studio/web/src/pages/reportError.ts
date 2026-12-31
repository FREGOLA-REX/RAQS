// Pure error classifier for Study Report loading failures (RQA-REPORT-01).
// Zero JSX so both Report.tsx and Node unit tests import the exact same contract.

export type ReportLoadErrorKind = "dataset_missing" | "study_not_found" | "forbidden" | "other";

export type ClassifiedReportError = {
  kind: ReportLoadErrorKind;
  code?: string;
  status?: number;
  rawMessage: string;
};

export function classifyReportLoadError(error: unknown): ClassifiedReportError {
  if (!error) return { kind: "other", rawMessage: "" };
  const errObj = typeof error === "object" ? (error as { code?: unknown; status?: unknown; message?: unknown }) : undefined;
  const code = typeof errObj?.code === "string" ? errObj.code : undefined;
  const status = typeof errObj?.status === "number" ? errObj.status : undefined;
  const rawMessage = error instanceof Error ? error.message : typeof errObj?.message === "string" ? errObj.message : String(error);

  if (
    code === "dataset_missing" ||
    code === "dataset_id" ||
    /\bdataset_missing\b|dataset manifest|No dataset\b|dataset .*missing|manifest\.json/i.test(rawMessage)
  ) {
    return { kind: "dataset_missing", ...(code ? { code } : {}), ...(status !== undefined ? { status } : {}), rawMessage };
  }

  if (
    status === 403 ||
    status === 401 ||
    code === "forbidden" ||
    code === "unauthorized" ||
    code === "sealed_evidence" ||
    code === "study_scope" ||
    /\b(forbidden|unauthorized|access denied|permission denied|sealed_evidence)\b/i.test(rawMessage)
  ) {
    return { kind: "forbidden", ...(code ? { code } : {}), ...(status !== undefined ? { status } : {}), rawMessage };
  }

  if (
    status === 404 ||
    code === "unknown_task" ||
    code === "study_missing" ||
    code === "task_missing" ||
    /\bunknown_task\b|no such study|study .*not found|task .*not found/i.test(rawMessage)
  ) {
    return { kind: "study_not_found", ...(code ? { code } : {}), ...(status !== undefined ? { status } : {}), rawMessage };
  }

  return { kind: "other", ...(code ? { code } : {}), ...(status !== undefined ? { status } : {}), rawMessage };
}
