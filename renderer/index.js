window.addEventListener('load', async () => {
  const result = await window.ddsreel.invokeReady();
  console.log('app:ready', JSON.stringify(result));
});