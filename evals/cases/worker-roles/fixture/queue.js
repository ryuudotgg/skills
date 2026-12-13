export function enqueue(job, schedule) {
  schedule(job, job.delay || 15);
}
