const { firefox } = require('playwright');

(async () => {
  console.log('Starting browser verification...\n');
  
  const browser = await firefox.launch({ headless: true });
  const context = await browser.createContext();
  const page = await context.newPage();
  
  // Capture all requests
  const requests = [];
  page.on('response', response => {
    const url = response.url();
    const method = response.request().method();
    const status = response.status();
    
    requests.push({ url, method, status });
    
    // Log API calls
    if (url.includes('/api/')) {
      console.log(`[${status}] ${method} ${url}`);
    }
  });
  
  // Capture console messages
  const consoleLogs = [];
  page.on('console', msg => {
    consoleLogs.push({ type: msg.type(), text: msg.text() });
  });
  
  console.log('Navigating to http://localhost:5173...');
  try {
    await page.goto('http://localhost:5173', { waitUntil: 'networkidle', timeout: 10000 });
  } catch (e) {
    console.log('Navigation timeout (expected for dev server): ' + e.message);
  }
  
  // Wait for any requests to complete
  await page.waitForTimeout(2000);
  
  // Get page title
  const title = await page.title();
  console.log(`\nPage Title: ${title}`);
  
  // Get page HTML to check for blockchain data
  const html = await page.content();
  
  // Look for blockchain-related data
  console.log('\n=== BLOCKCHAIN DATA IN PAGE ===');
  if (html.includes('mallchain-1')) {
    console.log('✓ Chain ID "mallchain-1" found in page HTML');
  }
  if (html.match(/32\d{3}/)) {
    console.log('✓ Block height found in page HTML');
  }
  
  // Filter requests
  console.log('\n=== API REQUESTS TO BACKEND ===');
  const apiRequests = requests.filter(r => r.url.includes('localhost:4000/api'));
  
  if (apiRequests.length === 0) {
    console.log('No API requests made to backend');
  } else {
    for (const req of apiRequests) {
      console.log(`${req.method.padEnd(6)} ${req.url.replace('http://localhost:4000', '')} → ${req.status}`);
    }
  }
  
  // Try to get response body from a blockchain API call
  console.log('\n=== FETCHING BLOCKCHAIN DATA FROM BACKEND ===');
  try {
    const response = await page.evaluate(async () => {
      const resp = await fetch('http://localhost:4000/api/blockchain/stats');
      return await resp.json();
    });
    console.log('Backend response:');
    console.log(JSON.stringify(response, null, 2));
  } catch (e) {
    console.log('Could not fetch: ' + e.message);
  }
  
  // Check console for errors
  console.log('\n=== BROWSER CONSOLE ===');
  const errors = consoleLogs.filter(l => l.type === 'error' && !l.text.includes('WebSocket'));
  if (errors.length > 0) {
    console.log('Errors found:');
    errors.forEach(e => console.log(`  [ERROR] ${e.text}`));
  } else {
    console.log('No critical console errors');
  }
  
  await browser.close();
})().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
