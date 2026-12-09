#!/usr/bin/env python3
import json
import time
from selenium import webdriver
from selenium.webdriver.firefox.options import Options
from selenium.common.exceptions import TimeoutException

print("=" * 70)
print("READ-ONLY WALLET VERIFICATION - FIREFOX BROWSER")
print("=" * 70)

options = Options()
options.headless = True
options.add_argument("--no-sandbox")

try:
    print("\n[1] Starting Firefox and navigating to Mission Control V14...")
    driver = webdriver.Firefox(options=options)
    driver.set_page_load_timeout(15)
    
    try:
        driver.get("http://localhost:5173")
    except TimeoutException:
        print("    Navigation timeout (acceptable)")
    
    time.sleep(3)
    
    # Get page title
    print(f"[2] Page loaded: {driver.title}")
    
    # Look for wallet/account data in the page
    print("\n[3] Checking for wallet data in page...")
    
    # Execute JavaScript to search for wallet addresses and balances
    script = """
    return {
        page_html: document.documentElement.innerHTML,
        found_addresses: [],
        found_balances: []
    };
    """
    
    page_data = driver.execute_script(script)
    html = page_data['page_html']
    
    # Search for common wallet patterns
    import re
    
    # Look for mall1... addresses
    addresses = re.findall(r'mall1[a-z0-9]{38,58}', html)
    unique_addresses = list(set(addresses))
    
    print(f"    Addresses found: {len(unique_addresses)}")
    for addr in unique_addresses[:5]:
        print(f"      - {addr}")
    
    # Look for balance displays
    balance_patterns = [
        r'160[,\d]*\.?\d*\s*(?:MLCNS|MLC)',
        r'(?:Balance|balance).*?(?:\d+[,\d]*\.?\d*)',
    ]
    
    for pattern in balance_patterns:
        matches = re.findall(pattern, html)
        if matches:
            print(f"    Balance patterns found: {matches[:3]}")
            break
    
    # Make an API call from the browser to get wallet data
    print("\n[4] Making wallet API calls from browser context...")
    
    test_address = "mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg"
    
    try:
        # Get account info
        account_info = driver.execute_script(f"""
        return fetch('http://localhost:4000/api/send/account/{test_address}')
            .then(r => r.json())
            .catch(e => ({{error: e.message}}));
        """)
        
        print(f"    Account Info from Backend:")
        print(f"      Account Number: {account_info.get('accountNumber', 'N/A')}")
        print(f"      Sequence: {account_info.get('sequence', 'N/A')}")
        
        # Get balance info
        balance_info = driver.execute_script(f"""
        return fetch('http://localhost:4000/api/send/mlcns/balance/{test_address}')
            .then(r => r.json())
            .catch(e => ({{error: e.message}}));
        """)
        
        print(f"\n    Balance Info from Backend:")
        print(f"      Address: {balance_info.get('address', 'N/A')}")
        print(f"      Balance (raw): {balance_info.get('balance', 'N/A')}")
        print(f"      Balance (display): {balance_info.get('balanceDisplay', 'N/A')}")
        print(f"      Available: {balance_info.get('available', 'N/A')}")
        print(f"      Locked: {balance_info.get('locked', 'N/A')}")
        print(f"      Denom: {balance_info.get('denom', 'N/A')}")
        print(f"      Unlock Time: {balance_info.get('unlockTime', 'N/A')}")
        
    except Exception as e:
        print(f"    Error fetching wallet data: {e}")
    
    # Get direct blockchain data
    print("\n[5] Comparing with Direct Blockchain Query...")
    
    try:
        # Get from blockchain REST API
        blockchain_balance = driver.execute_script(f"""
        return fetch('http://127.0.0.1:1317/cosmos/bank/v1beta1/balances/{test_address}')
            .then(r => r.json())
            .catch(e => ({{error: e.message}}));
        """)
        
        print(f"    Blockchain REST Response:")
        if 'balances' in blockchain_balance:
            for b in blockchain_balance['balances']:
                print(f"      {b['denom']}: {b['amount']}")
        else:
            print(f"      Error: {blockchain_balance.get('error', 'Unknown')}")
        
    except Exception as e:
        print(f"    Error: {e}")
    
    # Summary
    print("\n" + "=" * 70)
    print("WALLET VERIFICATION SUMMARY")
    print("=" * 70)
    
    if account_info and 'accountNumber' in account_info:
        print(f"✓ Account metadata retrieved from backend")
        print(f"  - Account Number: {account_info['accountNumber']}")
        print(f"  - Sequence: {account_info['sequence']}")
    
    if balance_info and 'balance' in balance_info:
        print(f"✓ Wallet balance retrieved from backend")
        print(f"  - Address: {balance_info['address']}")
        print(f"  - Balance: {balance_info['balance']} (mlc)")
        print(f"  - Denom: {balance_info['denom']}")
    
    if blockchain_balance and 'balances' in blockchain_balance:
        print(f"✓ Direct blockchain query successful")
        for b in blockchain_balance['balances']:
            if b['denom'] in ['mlc', 'MLCNS']:
                print(f"  - {b['denom']}: {b['amount']}")
        
        # Compare
        backend_balance = int(balance_info.get('balance', 0))
        blockchain_mlc = int(next((b['amount'] for b in blockchain_balance['balances'] if b['denom'] == 'mlc'), 0))
        
        if backend_balance == blockchain_mlc:
            print(f"✓ Backend balance matches blockchain: {backend_balance} == {blockchain_mlc}")
        else:
            print(f"✗ Balance mismatch: Backend {backend_balance} != Blockchain {blockchain_mlc}")
    
    if unique_addresses:
        print(f"✓ Wallet addresses found in page HTML: {len(unique_addresses)} unique")
    
    print("\n" + "=" * 70)
    print("READ-ONLY WALLET VERIFICATION: COMPLETE")
    print("=" * 70)
    
    driver.quit()
    
except Exception as e:
    print(f"\n✗ Error: {e}")
    try:
        driver.quit()
    except:
        pass
