-- Allow Studio to recover a render after the renderer process restarts.
ALTER TABLE render_jobs ADD COLUMN renderer_attempts INTEGER NOT NULL DEFAULT 0;
