/* the hosted copy has no companion PC service; it keeps itself for opening without internet */
window.SPRITE_HOSTED = true;
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
