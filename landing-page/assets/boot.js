(function () {
  var h = document.documentElement;
  h.classList.add('m-enter', 'mo-js');
  setTimeout(function () {
    h.classList.add('m-enter-done');
  }, 700);
  setTimeout(function () {
    h.classList.add('mo-safe');
  }, 2500);
})();
