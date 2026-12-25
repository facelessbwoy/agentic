import { useEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';

export function Dialog(props: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (!ref.current!.open) ref.current!.showModal();
  }, []);

  return (
    <dialog ref={ref} onClose={props.onClose} onClick={(e) => e.target === ref.current && props.onClose()}>
      <div className="dialog-inner">
        <header>
          <h2>{props.title}</h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={props.onClose}>
            <X size={16} />
          </button>
        </header>
        {props.children}
      </div>
    </dialog>
  );
}
