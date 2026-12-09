#!/usr/bin/env node
/**
 * Mallchain Wallet Connection Test
 * Verifies basic wallet-to-blockchain connectivity
 * 
 * Usage: node test-wallet-connection.js
 */

const axios = require('axios')

const CHAIN_RPC = process.env.CHAIN_RPC || 'http://127.0.0.1:26657'
const CHAIN_REST = process.env.CHAIN_REST || 'http://127.0.0.1:1317'
const TEST_ADDRESS = process.env.TEST_ADDRESS || 'mall14gqqqqqqqqqqqqqqqqqqqqqqqqqqqqq30eu8gz'

console.log('\n' + '='.repeat(60))
console.log('MALLCHAIN WALLET CONNECTION TEST')
console.log('='.repeat(60))
console.log(`\nRPC Endpoint:  ${CHAIN_RPC}`)
console.log(`REST Endpoint: ${CHAIN_REST}`)
console.log(`Test Address:  ${TEST_ADDRESS}`)
console.log('')

async function runTests() {
  const results = {
    passed: 0,
    failed: 0,
    tests: []
  }

  // Test 1: Network Status
  await test('Network Status (RPC)', async () => {
    const res = await axios.get(`${CHAIN_RPC}/status`, { timeout: 3500 })
    const status = res.data?.result
    
    if (!status) throw new Error('No status data returned')
    
    const latestBlock = parseInt(status.sync_info?.latest_block_height || '0', 10)
    const chainId = status.node_info?.network || 'unknown'
    
    console.log(`     Chain ID: ${chainId}`)
    console.log(`     Latest Block: ${latestBlock}`)
    console.log(`     Catching Up: ${status.sync_info?.catching_up ? 'Yes' : 'No'}`)
    
    if (latestBlock === 0) throw new Error('Latest block is 0')
    
    return { latestBlock, chainId }
  }, results)

  // Test 2: Account Query
  await test('Account Query (REST)', async () => {
    try {
      const res = await axios.get(
        `${CHAIN_REST}/cosmos/auth/v1beta1/accounts/${TEST_ADDRESS}`,
        { timeout: 4000 }
      )
      
      let account = res.data?.account
      if (!account) throw new Error('No account data')
      
      // Handle nested structures
      if (account.base_account) account = account.base_account
      if (account.base_vesting_account?.base_account) {
        account = account.base_vesting_account.base_account
      }
      
      const accountNumber = parseInt(account.account_number || account.accountNumber || '0', 10)
      const sequence = parseInt(account.sequence || '0', 10)
      
      console.log(`     Account Number: ${accountNumber}`)
      console.log(`     Sequence: ${sequence}`)
      console.log(`     Address: ${account.address || TEST_ADDRESS}`)
      
      return { accountNumber, sequence, address: account.address }
    } catch (error) {
      if (error.response?.status === 404) {
        console.log(`     ℹ Account does not exist on chain (not initialized)`)
        return { accountNumber: null, sequence: null, note: 'Account not found' }
      }
      throw error
    }
  }, results)

  // Test 3: Balance Query
  await test('Balance Query (REST)', async () => {
    const res = await axios.get(
      `${CHAIN_REST}/cosmos/bank/v1beta1/balances/${TEST_ADDRESS}`,
      { timeout: 3000 }
    )
    
    const balances = res.data?.balances || []
    
    console.log(`     Balances Found: ${balances.length}`)
    balances.forEach(b => {
      const amount = parseFloat(b.amount) / 1_000_000
      console.log(`       - ${b.denom}: ${amount.toFixed(6)}`)
    })
    
    return { balances }
  }, results)

  // Test 4: Validator Query
  await test('Validator Query (REST)', async () => {
    const res = await axios.get(
      `${CHAIN_REST}/cosmos/staking/v1beta1/validators`,
      { timeout: 3000 }
    )
    
    const validators = res.data?.validators || []
    
    console.log(`     Validators Found: ${validators.length}`)
    validators.slice(0, 3).forEach(v => {
      const tokens = parseFloat(v.tokens || '0') / 1_000_000
      console.log(`       - ${v.description?.moniker || 'Validator'}: ${tokens.toFixed(0)} tokens`)
    })
    
    return { validatorCount: validators.length }
  }, results)

  // Test 5: Block Query
  await test('Block Query (RPC)', async () => {
    const res = await axios.get(`${CHAIN_RPC}/block?height=1`, { timeout: 3000 })
    const block = res.data?.result?.block
    
    if (!block) throw new Error('No block data')
    
    const height = parseInt(block.header?.height || '0', 10)
    const txCount = block.data?.txs?.length || 0
    const timestamp = block.header?.time || 'unknown'
    
    console.log(`     Block Height: ${height}`)
    console.log(`     Transactions: ${txCount}`)
    console.log(`     Timestamp: ${timestamp}`)
    
    return { height, txCount }
  }, results)

  // Results Summary
  console.log('\n' + '='.repeat(60))
  console.log('TEST RESULTS')
  console.log('='.repeat(60))
  console.log(`✅ Passed: ${results.passed}`)
  console.log(`❌ Failed: ${results.failed}`)
  console.log(`📊 Total:  ${results.tests.length}`)
  console.log('')
  
  if (results.failed === 0) {
    console.log('🎉 ALL TESTS PASSED - Wallet connection is working!')
    console.log('')
    console.log('Next steps:')
    console.log('  1. Wallet can query network status ✅')
    console.log('  2. Wallet can query account info ✅')
    console.log('  3. Wallet can query balances ✅')
    console.log('  4. Ready for transaction signing & broadcasting')
    console.log('')
  } else {
    console.log('⚠️  Some tests failed. Check blockchain node status.')
    console.log('')
    console.log('Troubleshooting:')
    console.log('  - Is marketplaced running? Check: docker-compose ps')
    console.log('  - Are ports 26657 and 1317 accessible?')
    console.log('  - Check logs: docker-compose logs marketplaced')
    console.log('')
    process.exit(1)
  }
}

async function test(name, fn, results) {
  process.stdout.write(`\n[TEST] ${name}... `)
  
  try {
    const result = await fn()
    console.log('✅ PASSED')
    results.passed++
    results.tests.push({ name, status: 'passed', result })
  } catch (error) {
    console.log('❌ FAILED')
    console.log(`     Error: ${error.message}`)
    results.failed++
    results.tests.push({ name, status: 'failed', error: error.message })
  }
}

// Run tests
runTests().catch(error => {
  console.error('\n❌ Test suite failed:', error.message)
  process.exit(1)
})
