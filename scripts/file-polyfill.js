/* Polyfill global File for VSCE packaging on Node 18 */
if (typeof global.File === 'undefined') {
  class PolyfillFile extends Blob {
    constructor(parts, name, options = {}) {
      super(parts, options);
      this.name = name;
      this.lastModified = options.lastModified || Date.now();
    }
  }
  global.File = PolyfillFile;
}
