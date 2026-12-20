/* Marklar Core - yjs.js
   Dependencies: none
   The vendored library Yjs (src/vendor/yjs.js, MIT, 13.6.33).  build.py puts
   the library into the bundle of the core before the modules, so the model and
   the worker share ONE implementation of the CRDT in the page and in the
   worker.  The modules never reach the library through a global: they require
   this module. */
module.exports = { Y: __MK_YJS };
