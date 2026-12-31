// File reading only. Live versions and import previews supply their own exact snapshot;
// selecting a file never reads another asset, mounts a capability or executes its code.
import { useLayoutEffect, useRef } from "react";
import { CopyText } from "../ui/CopyText.tsx";
import { Icon } from "../ui/icons.tsx";
import { Segmented } from "../ui/kit.tsx";
import { useViewState } from "../ui/viewState.ts";
import { filesOf } from "./content.ts";
import { FileContent } from "./FileContent.tsx";
import { assets } from "../i18n/assets.ts";

const copy = assets.skill;

type Reading = {
  file?: string;
  mode: "preview" | "source";
  files: boolean;
  directories: Record<string, boolean>;
};

export function SkillFiles({ identity, readingKey = identity, content, title, compact = false }: {
  identity: string;
  readingKey?: string;
  content: Record<string, unknown>;
  title: string;
  compact?: boolean;
}) {
  const [reading, setReading] = useViewState<Reading>(`skill-files:${readingKey}`, () => ({ mode: "preview", files: true, directories: {} }));
  const files = filesOf(content);
  const file = files.find((item) => item.path === reading.file) ?? files[0]!;
  const markdown = /\.md$/i.test(file.path);
  const mode = markdown ? reading.mode : "source";
  const groups = [
    { key: "Instructions", title: copy.instructions, prefix: "", items: files.filter((item) => item.path === "SKILL.md") },
    { key: "References", title: copy.references, prefix: "references/", items: files.filter((item) => item.path.startsWith("references/")) },
    { key: "Scripts", title: copy.scripts, prefix: "scripts/", items: files.filter((item) => item.path.startsWith("scripts/")) },
  ].filter((group) => group.items.length);

  return <div className="skill-reader">
    <div className="skill-reader-toolbar">
      <div className="skill-file-heading">
        {files.length > 1 ? <button className="button quiet small" aria-label={copy.showFiles} aria-expanded={reading.files} onClick={() => setReading((previous) => ({ ...previous, files: !previous.files }))}>
          <Icon name="folder" size={14} /> {copy.files(files.length)}
        </button> : null}
        <span className="skill-reader-label" title={file.path}>{file.path === "SKILL.md" ? copy.instructions : file.path}</span>
      </div>
      <div className="row">
        {markdown ? <Segmented label={copy.contentView} value={mode} options={[{ value: "preview", label: copy.read }, { value: "source", label: copy.source }]} onChange={(mode) => setReading((previous) => ({ ...previous, mode }))} /> : null}
        <CopyText text={file.text} label={copy.copy(file.path)} />
      </div>
    </div>
    <div className={`skill-files-layout${files.length > 1 && reading.files ? " with-files" : ""}`}>
      {files.length > 1 && reading.files ? <nav className="skill-package-files" aria-label={copy.packageFiles}>
        {groups.map((group) => <details key={group.key} open={reading.directories[group.key] ?? true} onToggle={(event) => {
          const open = event.currentTarget.open;
          setReading((previous) => previous.directories[group.key] === open ? previous : { ...previous, directories: { ...previous.directories, [group.key]: open } });
        }}>
          <summary><Icon name={group.prefix ? "folder" : "book"} size={12} /><span>{group.title}</span><span className="skill-file-count">{group.items.length}</span><Icon name="chevron" size={11} /></summary>
          <ul>{group.items.map((item) => <li key={item.path}>
            <button type="button" data-skill-file={item.path} aria-current={item.path === file.path ? "true" : undefined} title={item.path} onClick={() => setReading((previous) => ({ ...previous, file: item.path, mode: "preview" }))}>
              <Icon name="file" size={13} /><span>{item.path.slice(group.prefix.length)}</span>
            </button>
          </li>)}</ul>
        </details>)}
      </nav> : null}
      <SkillFile key={`${identity}:${file.path}`} identity={`${identity}:${file.path}`} path={file.path} text={file.text} mode={mode} title={title} compact={compact} />
    </div>
  </div>;
}

function SkillFile({ identity, path, text, mode, title, compact }: {
  identity: string;
  path: string;
  text: string;
  mode: "preview" | "source";
  title: string;
  compact: boolean;
}) {
  const [offset, setOffset] = useViewState(`skill-file-position:${identity}:${mode}`, () => 0);
  const reader = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (reader.current) reader.current.scrollTop = offset; }, [identity, mode]);
  return <div ref={reader} className={`skill-content${compact ? " compact" : ""}`} role="region" aria-label={mode === "source" ? copy.exactSource(path) : copy.content(path)} tabIndex={0} onScroll={(event) => setOffset(event.currentTarget.scrollTop)}>
    {text ? mode === "source" ? <pre className="code-block">{text}</pre> : <FileContent path={path} text={text} pageTitle={title} showSource={false} /> : <div className="faint">{copy.empty}</div>}
  </div>;
}
