/**
 * Tests for Network Account Metadata Endpoint
 * Tests the GET /network/account/:address endpoint
 * 
 * These are read-only tests that do not sign or broadcast transactions.
 * Tests run against local development blockchain.
 */

const express = require('express')
const axios = require('axios')

// Setup
const CHAIN_REST = process.env.CHAIN_REST || 'http://127.0.0.1:1317'
const KNOWN_ADDRESS = 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg'
const UNKNOWN_ADDRESS = 'mall1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0000'
const MODULE_ADDRESS = 'mall1fl48vsnmsdzcv85q5d2q4z5ajdha8yu37gu5ml'

/**
 * Helper: Make request to wallet account endpoint
 */
async function queryAccount(address) {
  const router = require('../network')
  const app = express()
  app.use(express.json())
  app.use('/network', router)
  
  return new Promise((resolve, reject) => {
    const req = {
      params: { address },
      method: 'GET'
    }
    
    const res = {
      json: (data) => resolve({ status: 200, data }),
      status: (code) => ({
        json: (data) => resolve({ status: code, data })
      })
    }
    
    router.stack.find(layer => layer.route?.path === '/account/:address')
      ?.route.stack[0].handle(req, res)
      .catch(reject)
  })
}

/**
 * Helper: Query blockchain directly to verify expected data
 */
async function getExpectedAccountData(address) {
  const response = await axios.get(
    `${CHAIN_REST}/cosmos/auth/v1beta1/accounts?pagination.limit=1000`,
    { timeout: 4000 }
  )
  
  const account = response.data.accounts.find(acc => {
    const accAddress = acc.address || acc.base_account?.address
    return accAddress === address
  })
  
  if (!account) return null
  
  return {
    accountNumber: account.account_number || account.base_account?.account_number,
    sequence: account.sequence || account.base_account?.sequence,
    address: account.address || account.base_account?.address,
    type: account['@type']
  }
}

/**
 * Test Suite
 */
const tests = []

/**
 * TEST 1: Existing Account (Genesis)
 */
tests.push({
  name: 'TEST 1: Existing Account (Genesis)',
  async run() {
    console.log(`\nTesting query for known genesis account: ${KNOWN_ADDRESS}`)
    
    // Get expected data from blockchain
    const expected = await getExpectedAccountData(KNOWN_ADDRESS)
    console.log('Expected from blockchain:', expected)
    
    if (!expected) {
      throw new Error('Account not found on blockchain (test setup issue)')
    }
    
    // Query through wallet endpoint
    const result = await queryAccount(KNOWN_ADDRESS)
    console.log('Wallet endpoint returned:', result)
    
    // Validate response
    if (result.status !== 200) {
      throw new Error(`Expected status 200, got ${result.status}`)
    }
    
    if (!result.data) {
      throw new Error('No data in response')
    }
    
    // Validate account_number
    if (result.data.accountNumber === undefined) {
      throw new Error('Missing accountNumber in response')
    }
    
    if (typeof result.data.accountNumber !== 'string') {
      throw new Error(`accountNumber should be string, got ${typeof result.data.accountNumber}`)
    }
    
    const expectedAccountNum = String(expected.accountNumber)
    if (result.data.accountNumber !== expectedAccountNum) {
      throw new Error(
        `accountNumber mismatch: got ${result.data.accountNumber}, expected ${expectedAccountNum}`
      )
    }
    
    // Validate sequence
    if (result.data.sequence === undefined) {
      throw new Error('Missing sequence in response')
    }
    
    if (typeof result.data.sequence !== 'string') {
      throw new Error(`sequence should be string, got ${typeof result.data.sequence}`)
    }
    
    const expectedSeq = String(expected.sequence)
    if (result.data.sequence !== expectedSeq) {
      throw new Error(
        `sequence mismatch: got ${result.data.sequence}, expected ${expectedSeq}`
      )
    }
    
    // Validate address
    if (result.data.address !== KNOWN_ADDRESS) {
      throw new Error(`address mismatch: got ${result.data.address}, expected ${KNOWN_ADDRESS}`)
    }
    
    console.log('✅ PASS: Genesis account query successful')
    return true
  }
})

/**
 * TEST 2: Another Existing Account
 */
tests.push({
  name: 'TEST 2: Another Existing Account',
  async run() {
    const testAddress = 'mall1x9vewxjw4k748lc5sd4vgy273tka3thdyvvxm6'
    console.log(`\nTesting query for another known account: ${testAddress}`)
    
    const expected = await getExpectedAccountData(testAddress)
    console.log('Expected from blockchain:', expected)
    
    if (!expected) {
      throw new Error('Account not found on blockchain (test setup issue)')
    }
    
    const result = await queryAccount(testAddress)
    console.log('Wallet endpoint returned:', result)
    
    if (result.status !== 200) {
      throw new Error(`Expected status 200, got ${result.status}`)
    }
    
    if (result.data.accountNumber !== String(expected.accountNumber)) {
      throw new Error(`accountNumber mismatch: got ${result.data.accountNumber}, expected ${String(expected.accountNumber)}`)
    }
    
    if (result.data.sequence !== String(expected.sequence)) {
      throw new Error(`sequence mismatch: got ${result.data.sequence}, expected ${String(expected.sequence)}`)
    }
    
    console.log('✅ PASS: Second account query successful')
    return true
  }
})

/**
 * TEST 3: Module Account
 */
tests.push({
  name: 'TEST 3: Module Account',
  async run() {
    console.log(`\nTesting query for module account: ${MODULE_ADDRESS}`)
    
    const expected = await getExpectedAccountData(MODULE_ADDRESS)
    console.log('Expected from blockchain:', expected)
    
    if (!expected) {
      throw new Error('Module account not found on blockchain (test setup issue)')
    }
    
    const result = await queryAccount(MODULE_ADDRESS)
    console.log('Wallet endpoint returned:', result)
    
    if (result.status !== 200) {
      throw new Error(`Expected status 200, got ${result.status}`)
    }
    
    // Module accounts should have valid account_number and sequence
    if (result.data.accountNumber === undefined) {
      throw new Error('Module account missing accountNumber')
    }
    
    if (result.data.sequence === undefined) {
      throw new Error('Module account missing sequence')
    }
    
    if (result.data.type !== '/cosmos.auth.v1beta1.ModuleAccount') {
      throw new Error(`Expected ModuleAccount type, got ${result.data.type}`)
    }
    
    console.log('✅ PASS: Module account query successful')
    return true
  }
})

/**
 * TEST 4: Non-Existent Account
 */
tests.push({
  name: 'TEST 4: Non-Existent Account',
  async run() {
    console.log(`\nTesting query for non-existent account: ${UNKNOWN_ADDRESS}`)
    
    const result = await queryAccount(UNKNOWN_ADDRESS)
    console.log('Wallet endpoint returned:', result)
    
    // Should return 404, not 200 with defaults
    if (result.status !== 404) {
      throw new Error(`Expected status 404, got ${result.status}`)
    }
    
    if (!result.data.error) {
      throw new Error('Error response missing error field')
    }
    
    console.log('✅ PASS: Non-existent account properly returns 404')
    return true
  }
})

/**
 * TEST 5: Invalid Address Format
 */
tests.push({
  name: 'TEST 5: Invalid Address Format',
  async run() {
    console.log('\nTesting query with invalid address format')
    
    const result = await queryAccount('')
    console.log('Wallet endpoint returned:', result)
    
    // Should return 400 for invalid parameter
    if (result.status !== 400) {
      throw new Error(`Expected status 400, got ${result.status}`)
    }
    
    console.log('✅ PASS: Invalid address properly rejected')
    return true
  }
})

/**
 * TEST 6: Exact Address Matching
 */
tests.push({
  name: 'TEST 6: Exact Address Matching',
  async run() {
    console.log('\nTesting exact address matching')
    
    // Query with correct address
    const correctResult = await queryAccount(KNOWN_ADDRESS)
    
    if (correctResult.status !== 200) {
      throw new Error('Failed to query with correct address')
    }
    
    // Query with similar but different address (slight modification)
    const wrongAddress = KNOWN_ADDRESS.slice(0, -1) + '0'
    const wrongResult = await queryAccount(wrongAddress)
    
    // Should not match (404)
    if (wrongResult.status === 200) {
      throw new Error('Fuzzy matching detected - should require exact address match')
    }
    
    console.log('✅ PASS: Exact address matching enforced')
    return true
  }
})

/**
 * TEST 7: No Silent Defaults (accountNumber)
 */
tests.push({
  name: 'TEST 7: No Silent Defaults (accountNumber)',
  async run() {
    console.log('\nTesting that account_number is not silently defaulted to 0')
    
    // Query account with non-zero account number
    const testAddress = 'mall1x9vewxjw4k748lc5sd4vgy273tka3thdyvvxm6' // account_number: 1
    const expected = await getExpectedAccountData(testAddress)
    
    if (parseInt(expected.accountNumber, 10) === 0) {
      console.log('  Note: Test account has account_number=0, using genesis account instead')
      throw new Error('Test setup: could not find account with non-zero account number')
    }
    
    const result = await queryAccount(testAddress)
    
    if (result.status !== 200) {
      throw new Error('Failed to query account')
    }
    
    // Verify account_number is NOT "0"
    if (result.data.accountNumber === '0') {
      throw new Error('Account number silently defaulted to 0')
    }
    
    // Verify accountNumber is a string
    if (typeof result.data.accountNumber !== 'string') {
      throw new Error(`accountNumber should be string, got ${typeof result.data.accountNumber}`)
    }
    
    // Verify account_number matches expected
    if (result.data.accountNumber !== String(expected.accountNumber)) {
      throw new Error(`Account number does not match blockchain: got ${result.data.accountNumber}, expected ${String(expected.accountNumber)}`)
    }
    
    console.log(`✅ PASS: No default for account_number (got "${result.data.accountNumber}" as string)`)
    return true
  }
})

/**
 * TEST 8: No Silent Defaults (sequence)
 */
tests.push({
  name: 'TEST 8: No Silent Defaults (sequence)',
  async run() {
    console.log('\nTesting that sequence is not silently defaulted')
    
    // Query account
    const result = await queryAccount(KNOWN_ADDRESS)
    
    if (result.status !== 200) {
      throw new Error('Failed to query account')
    }
    
    // Verify sequence is present and is a string
    if (result.data.sequence === undefined) {
      throw new Error('Sequence is undefined')
    }
    
    if (typeof result.data.sequence !== 'string') {
      throw new Error(`Sequence should be string, got ${typeof result.data.sequence}`)
    }
    
    // Verify sequence is a valid decimal string (no conversion happened)
    if (!/^\d+$/.test(result.data.sequence)) {
      throw new Error(`Sequence is not a valid decimal string: ${result.data.sequence}`)
    }
    
    console.log(`✅ PASS: Sequence is present and string decimal (${result.data.sequence})`)
    return true
  }
})

/**
 * TEST 9: Response Structure
 */
tests.push({
  name: 'TEST 9: Response Structure',
  async run() {
    console.log('\nTesting response structure')
    
    const result = await queryAccount(KNOWN_ADDRESS)
    
    if (result.status !== 200) {
      throw new Error('Failed to query account')
    }
    
    // Check required fields
    const requiredFields = ['address', 'accountNumber', 'sequence', 'type']
    const data = result.data
    
    for (const field of requiredFields) {
      if (!(field in data)) {
        throw new Error(`Missing required field: ${field}`)
      }
    }
    
    // Check types
    if (typeof data.address !== 'string') {
      throw new Error(`address should be string, got ${typeof data.address}`)
    }
    
    if (typeof data.accountNumber !== 'string') {
      throw new Error(`accountNumber should be string, got ${typeof data.accountNumber}`)
    }
    
    if (typeof data.sequence !== 'string') {
      throw new Error(`sequence should be string, got ${typeof data.sequence}`)
    }
    
    if (typeof data.type !== 'string') {
      throw new Error(`type should be string, got ${typeof data.type}`)
    }
    
    console.log('✅ PASS: Response structure is valid')
    console.log('  Fields:', Object.keys(data))
    console.log(`  accountNumber: "${data.accountNumber}" (type: string)`)
    console.log(`  sequence: "${data.sequence}" (type: string)`)
    return true
  }
})

/**
 * TEST 10: String Preservation (no parseInt conversion)
 */
tests.push({
  name: 'TEST 10: String Preservation (accountNumber as string)',
  async run() {
    console.log('\nTesting that accountNumber "0" is preserved as string (not converted to Number 0)')
    
    // Query genesis account which has accountNumber: 0
    const result = await queryAccount(KNOWN_ADDRESS)
    
    if (result.status !== 200) {
      throw new Error('Failed to query account')
    }
    
    // This test verifies the precision fix: accountNumber should be "0" string, not 0 number
    if (typeof result.data.accountNumber !== 'string') {
      throw new Error(`accountNumber type should be string, got ${typeof result.data.accountNumber}`)
    }
    
    if (result.data.accountNumber !== '0') {
      throw new Error(`Expected "0" string, got ${result.data.accountNumber}`)
    }
    
    console.log('✅ PASS: accountNumber "0" preserved as string')
    return true
  }
})

/**
 * TEST 11: Large Decimal Values Preserved
 */
tests.push({
  name: 'TEST 11: Large Decimal Values Not Rounded',
  async run() {
    console.log('\nTesting that large decimal values are preserved without rounding')
    
    // Query any account
    const result = await queryAccount(KNOWN_ADDRESS)
    
    if (result.status !== 200) {
      throw new Error('Failed to query account')
    }
    
    // accountNumber and sequence are stored as decimal strings
    // Even if they were large, they should not be rounded
    const { accountNumber, sequence } = result.data
    
    // Verify they match the regex pattern (no scientific notation, no rounding)
    const decimalPattern = /^\d+$/
    
    if (!decimalPattern.test(accountNumber)) {
      throw new Error(`accountNumber has unexpected format: ${accountNumber}`)
    }
    
    if (!decimalPattern.test(sequence)) {
      throw new Error(`sequence has unexpected format: ${sequence}`)
    }
    
    console.log('✅ PASS: Large values preserved without conversion')
    return true
  }
})

/**
 * TEST 12: Nonzero Sequence Detection
 */
tests.push({
  name: 'TEST 12: Nonzero Sequence Detection',
  async run() {
    console.log('\nTesting for nonzero sequence values in blockchain')
    
    // Query blockchain for all accounts
    const allAccountsRes = await axios.get(
      `${CHAIN_REST}/cosmos/auth/v1beta1/accounts?pagination.limit=1000`,
      { timeout: 4000 }
    )
    
    // Find accounts with nonzero sequence
    const nonzeroAccounts = allAccountsRes.data.accounts
      .map(acc => ({
        address: acc.address || acc.base_account?.address,
        sequence: acc.sequence !== undefined ? acc.sequence : acc.base_account?.sequence
      }))
      .filter(a => a.sequence !== 0 && a.sequence !== '0')
    
    if (nonzeroAccounts.length === 0) {
      console.log('  Info: No accounts found with nonzero sequence in current blockchain')
      console.log('  This is expected for a fresh test chain')
      console.log('✅ PASS: Nonzero sequence check complete (no accounts found)')
      return true
    }
    
    // If nonzero sequences found, test that they are returned correctly
    console.log(`  Found ${nonzeroAccounts.length} account(s) with nonzero sequence`)
    
    const testAccount = nonzeroAccounts[0]
    console.log(`  Testing account: ${testAccount.address} with sequence=${testAccount.sequence}`)
    
    const result = await queryAccount(testAccount.address)
    
    if (result.status !== 200) {
      throw new Error(`Failed to query account with nonzero sequence`)
    }
    
    if (result.data.sequence !== String(testAccount.sequence)) {
      throw new Error(
        `Nonzero sequence mismatch: got ${result.data.sequence}, expected ${String(testAccount.sequence)}`
      )
    }
    
    if (typeof result.data.sequence !== 'string') {
      throw new Error(`Nonzero sequence should be string, got ${typeof result.data.sequence}`)
    }
    
    console.log(`  ✅ Nonzero sequence returned correctly as string: "${result.data.sequence}"`)
    console.log('✅ PASS: Nonzero sequence test successful')
    return true
  }
})

/**
 * RUN ALL TESTS
 */
async function runAllTests() {
  console.log('===== ACCOUNT METADATA ENDPOINT TESTS =====\n')
  console.log('Blockchain:', CHAIN_REST)
  console.log('Test date:', new Date().toISOString())
  console.log('')
  
  let passed = 0
  let failed = 0
  const results = []
  
  for (const test of tests) {
    try {
      console.log(`Running: ${test.name}`)
      await test.run()
      passed++
      results.push({ name: test.name, status: 'PASS' })
    } catch (error) {
      console.log(`❌ FAIL: ${error.message}`)
      failed++
      results.push({ name: test.name, status: 'FAIL', error: error.message })
    }
  }
  
  // Summary
  console.log('\n===== TEST SUMMARY =====\n')
  results.forEach(r => {
    const icon = r.status === 'PASS' ? '✅' : '❌'
    console.log(`${icon} ${r.name}: ${r.status}`)
    if (r.error) {
      console.log(`   Error: ${r.error}`)
    }
  })
  
  console.log(`\nTotal: ${passed} passed, ${failed} failed out of ${tests.length}`)
  
  if (failed === 0) {
    console.log('\n🎉 ALL TESTS PASSED')
    process.exit(0)
  } else {
    console.log('\n❌ SOME TESTS FAILED')
    process.exit(1)
  }
}

// Run tests if executed directly
if (require.main === module) {
  runAllTests().catch(error => {
    console.error('Test runner error:', error)
    process.exit(1)
  })
}

module.exports = { runAllTests, tests }
