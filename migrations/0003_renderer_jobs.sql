-- Renderer service job tracking. Additive and safe for existing Studio accounts.
ALTER TABLE render_jobs ADD COLUMN renderer_job_id TEXT;
CREATE INDEX IF NOT EXISTS render_jobs_renderer_job_id_idx
  ON render_jobs(renderer_job_id);
