import { useState, type DragEvent, type ReactNode } from 'react';
import { Upload } from 'lucide-react';

interface Props {
  onFiles: (files: File[]) => void;
  disabled?: boolean;
  children: ReactNode;
}

export function FileDropzone({ onFiles, disabled, children }: Props) {
  const [dragging, setDragging] = useState(false);

  const onDragOver = (e: DragEvent) => {
    if (disabled) return;
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    setDragging(true);
  };

  const onDragLeave = (e: DragEvent) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setDragging(false);
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (disabled) return;
    const list = Array.from(e.dataTransfer?.files ?? []);
    if (list.length > 0) onFiles(list);
  };

  return (
    <div
      className={dragging ? 'dropzone dragging' : 'dropzone'}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {children}
      {dragging && (
        <div className="drop-overlay" role="presentation">
          <div className="drop-card">
            <Upload size={22} />
            <strong>Drop files to attach</strong>
            <span>Images, PDFs, code, CSV, notebooks, or ZIP archives</span>
          </div>
        </div>
      )}
    </div>
  );
}
