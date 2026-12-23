import React, { useEffect, useState } from 'react';
import { Box, Cpu, FileCode2, FolderOpen, Plus, X } from 'lucide-react';
import { formatVersion, type ProjectState, type ProjectSummary } from '../types';

export interface CreateProjectInput {
  name: string;
  description?: string;
  seedDemo: boolean;
}

export interface ProjectLauncherModalProps {
  projects: ProjectSummary[];
  activeProject?: ProjectState | null;
  activeVersion?: string;
  activePartCount?: number;
  busy?: boolean;
  canClose: boolean;
  onClose: () => void;
  onSelectProject: (projectId: string) => void | Promise<void>;
  onCreateProject: (input: CreateProjectInput) => void | Promise<void>;
}

type StarterTemplate = 'starter' | 'blank';

function resolveProjectVersion(
  summary: ProjectSummary,
  isCurrent: boolean,
  activeVersion?: string,
): string | null {
  if (summary.version?.trim()) return summary.version.trim();
  if (isCurrent && activeVersion && activeVersion !== 'V—') return activeVersion;
  if (typeof summary.revNumber === 'number' || summary.activeRevisionId) {
    const formatted = formatVersion({
      version: summary.version,
      revNumber: summary.revNumber,
      id: summary.activeRevisionId,
    });
    return formatted === 'V—' ? null : formatted;
  }
  return null;
}

export const ProjectLauncherModal: React.FC<ProjectLauncherModalProps> = ({
  projects,
  activeProject,
  activeVersion,
  activePartCount,
  busy = false,
  canClose,
  onClose,
  onSelectProject,
  onCreateProject,
}) => {
  const [name, setName] = useState('');
  const [template, setTemplate] = useState<StarterTemplate>('starter');

  useEffect(() => {
    if (!canClose) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [canClose, onClose]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || busy) return;
    void onCreateProject({
      name: trimmed,
      seedDemo: template === 'starter',
    });
    setName('');
  };

  const displayProjects: ProjectSummary[] =
    projects.length > 0
      ? projects
      : activeProject
        ? [
            {
              id: activeProject.id,
              name: activeProject.name,
              description: activeProject.description,
              version: activeVersion,
              partCount: activePartCount,
              createdAt: '',
              updatedAt: '',
            },
          ]
        : [];

  return (
    <div
      className="modal-backdrop launcher-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Project Launcher"
      onClick={() => {
        if (canClose) onClose();
      }}
    >
      <div className="modal-panel launcher-panel" onClick={(e) => e.stopPropagation()}>
        <div className="launcher-header">
          <div className="launcher-brand">
            <span className="launcher-mark">BF</span>
            <div className="launcher-title-group">
              <h2 className="launcher-title">BuilderFlow</h2>
              <span className="launcher-subtitle">Hardware Workspace</span>
            </div>
          </div>
          {canClose && (
            <button
              type="button"
              className="icon-btn"
              onClick={onClose}
              title="Close (Esc)"
              aria-label="Close"
            >
              <X size={15} />
            </button>
          )}
        </div>

        <section className="launcher-section" aria-label="Your Projects">
          <div className="launcher-section-header">
            <span>Your Projects</span>
            <span className="launcher-count">{displayProjects.length}</span>
          </div>

          {displayProjects.length === 0 ? (
            <div className="launcher-empty">
              <FolderOpen size={18} />
              <span>No projects yet. Create one below to start designing.</span>
            </div>
          ) : (
            <div className="launcher-grid">
              {displayProjects.map((p) => {
                const isCurrent = p.id === activeProject?.id;
                const ver = resolveProjectVersion(p, isCurrent, activeVersion);
                const partCount = isCurrent ? (activePartCount ?? p.partCount) : p.partCount;
                return (
                  <button
                    key={p.id}
                    type="button"
                    className={`launcher-card ${isCurrent ? 'is-active' : ''}`}
                    disabled={busy}
                    onClick={() => {
                      if (isCurrent && canClose) {
                        onClose();
                      } else {
                        void onSelectProject(p.id);
                      }
                    }}
                  >
                    <div className="launcher-card-top">
                      <span className="launcher-card-name">{p.name}</span>
                      {ver && <span className="launcher-version-pill">{ver}</span>}
                    </div>
                    <div className="launcher-card-meta">
                      <span className="launcher-card-stat">
                        <Box size={11} />
                        {typeof partCount === 'number'
                          ? `${partCount} ${partCount === 1 ? 'part' : 'parts'}`
                          : '— parts'}
                      </span>
                      {isCurrent && <span className="launcher-active-tag">Open</span>}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        <form className="launcher-section launcher-form" onSubmit={handleSubmit}>
          <div className="launcher-section-header">
            <span>New Project</span>
          </div>

          <input
            type="text"
            className="launcher-input"
            placeholder="Project name (e.g. Desk Sensor Enclosure)"
            value={name}
            autoFocus={displayProjects.length === 0}
            onChange={(e) => setName(e.target.value)}
          />

          <div className="launcher-templates" role="radiogroup" aria-label="Starter template">
            <button
              type="button"
              role="radio"
              aria-checked={template === 'starter'}
              className={`launcher-template ${template === 'starter' ? 'is-selected' : ''}`}
              onClick={() => setTemplate('starter')}
            >
              <Cpu size={14} />
              <div className="launcher-template-text">
                <span className="launcher-template-name">ESP32-S3 + OLED Starter</span>
                <span className="launcher-template-desc">Enclosure, PCB &amp; BOM included</span>
              </div>
            </button>

            <button
              type="button"
              role="radio"
              aria-checked={template === 'blank'}
              className={`launcher-template ${template === 'blank' ? 'is-selected' : ''}`}
              onClick={() => setTemplate('blank')}
            >
              <FileCode2 size={14} />
              <div className="launcher-template-text">
                <span className="launcher-template-name">Blank Workspace</span>
                <span className="launcher-template-desc">Empty canvas ready for CAD</span>
              </div>
            </button>
          </div>

          <div className="launcher-form-actions">
            {canClose && (
              <button type="button" className="btn-ghost" onClick={onClose}>
                Cancel
              </button>
            )}
            <button
              type="submit"
              className="btn-primary launcher-create-btn"
              disabled={!name.trim() || busy}
            >
              <Plus size={13} />
              <span>{busy ? 'Creating…' : 'Create Project'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
