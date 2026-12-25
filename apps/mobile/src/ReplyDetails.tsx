import { App } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import { groundingSourceHost, type Citation } from "@kuroneko/protocol/citations";
import { useState } from "react";
import { Quote } from "lucide-react";
import { sourceSiteLabel } from "./citations";
import { sourceDomain } from "./copy";
import { ExternalLink } from "./ExternalLink";
import { SourceMark } from "./SourceMark";
import { diagnosticText, type ReplyDetails as Details } from "./message-details";
import { storage } from "./storage";
import { Panel } from "./Panels";

function Diagnostics({ details }: { details: Details }) {
  const [copyStatus, setCopyStatus] = useState("");
  async function copy() {
    try {
      const version = Capacitor.isNativePlatform() ? (await App.getInfo()).version : "Web";
      await storage.copy(diagnosticText(details, version));
      setCopyStatus("已复制");
    } catch { setCopyStatus("复制失败"); }
  }
  return <>
    {details.code && <p>错误码 <code>{details.code}</code></p>}
    {details.requestId && <p>请求编号 <code>{details.requestId}</code></p>}
    <button type="button" className="action-chip" onClick={() => void copy()}>复制诊断信息</button>
    <span role="status">{copyStatus}</span>
  </>;
}

export function SourcesPanel({ sources, close }: { sources: Citation[]; close(): void }) {
  return <Panel title="参考来源" handleOnly close={close}>
    <ol className="source-sheet-list" aria-label="来源列表">{sources.map(({ url, title, siteName }) => {
      const site = sourceSiteLabel(url, siteName);
      const publisher = groundingSourceHost(url, title);
      const domain = publisher ?? sourceDomain(url);
      const label = title.trim().toLowerCase().replace(/^www\./, "");
      const pageTitle = publisher ? undefined : label && label !== domain && label !== site.toLowerCase() ? title : url;
      return <li key={url}>
        <ExternalLink href={url}>
          <span className="source-sheet-site">
            <SourceMark className="source-sheet-mark" site={site} />
            {site}
          </span>
          {pageTitle && <span className="source-sheet-title">{pageTitle}</span>}
          {(!publisher || domain !== site) && <span className="source-sheet-domain">{domain}</span>}
        </ExternalLink>
      </li>;
    })}</ol>
  </Panel>;
}

export function ReplyDetailsPanel({ details, close, quote, noRoom }: {
  details: Details; close(): void; quote?(): void; noRoom?: boolean;
}) {
  const { usage, failedAttempt } = details;
  return <Panel title="消息详情" close={close}>
    <div className="reply-details">
      {(quote || noRoom) && <button type="button" className="reply-quote" onClick={quote} disabled={noRoom}>
        <Quote size={17} strokeWidth={1.9} aria-hidden="true" />
        <span>引用追问</span>
        {noRoom && <small>剩余空间不足，请先缩短草稿</small>}
      </button>}
      {usage ? <dl className="reply-usage">
        <div><dt>输入 Token</dt><dd>{usage.inputTokens.toLocaleString("zh-CN")}</dd></div>
        <div className="usage-cached"><dt>其中缓存命中</dt><dd>{usage.cachedInputTokens?.toLocaleString("zh-CN") ?? "未提供"}</dd></div>
        <div><dt>输出 Token</dt><dd>{usage.outputTokens.toLocaleString("zh-CN")}</dd></div>
      </dl> : <p className="quiet">这次请求未返回用量明细。</p>}
      {(details.requestId || details.code) && <details>
        <summary>诊断信息</summary>
        <Diagnostics details={details} />
      </details>}
      {failedAttempt && <details>
        <summary>最近一次重试的诊断信息</summary>
        {failedAttempt.usage && <p>输入 {failedAttempt.usage.inputTokens.toLocaleString()} · 输出 {failedAttempt.usage.outputTokens.toLocaleString()} token</p>}
        <Diagnostics details={failedAttempt} />
      </details>}
    </div>
  </Panel>;
}
