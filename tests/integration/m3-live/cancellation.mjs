// Optional for the alert fixture; other commerce fixtures retain their normal behavior.
let cancellation;

export function setCommerceCancellation(value) {
  cancellation = value;
}

export function commerceCancellation() {
  return cancellation;
}
