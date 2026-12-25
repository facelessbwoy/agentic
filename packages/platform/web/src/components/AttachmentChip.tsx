import { FileArchive, FileCode2, FileSpreadsheet, FileText, Image as ImageIcon, X } from 'lucide-react';
import type { UploadedFileRef } from '../lib/types.ts';

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function FileIcon({ file }: { file: UploadedFileRef }) {
  if (file.category === 'image') return <ImageIcon size={13} />;
  if (file.category === 'zip') return <FileArchive size={13} />;
  if (file.formatLabel === 'CSV') return <FileSpreadsheet size={13} />;
  if (file.formatLabel === 'CODE' || file.formatLabel === 'NB') return <FileCode2 size={13} />;
  return <FileText size={13} />;
}

interface Props {
  file: UploadedFileRef;
  onRemove?: () => void;
}

export function AttachmentChip({ file, onRemove }: Props) {
  const isScannedPdf = file.category === 'pdf' && file.isScanned;
  const label = file.originalName || file.filename;

  return (
    <span className="att-chip" title={label}>
      {file.category === 'image' && file.previewUrl ? (
        <img className="att-thumb" src={file.previewUrl} alt={label} />
      ) : (
        <span className="att-icon">
          <FileIcon file={file} />
        </span>
      )}
      <span className="att-name">{label}</span>
      <span className={isScannedPdf ? 'att-badge scanned' : 'att-badge'}>
        {file.formatLabel}
      </span>
      <span className="att-meta">
        {file.pageCount ? `${file.pageCount}p · ` : ''}
        {file.extractedFiles ? `${file.extractedFiles.length}f · ` : ''}
        {formatSize(file.sizeBytes)}
      </span>
      {onRemove && (
        <button
          type="button"
          className="att-remove"
          aria-label={`Remove ${label}`}
          onClick={onRemove}
        >
          <X size={12} />
        </button>
      )}
    </span>
  );
}
