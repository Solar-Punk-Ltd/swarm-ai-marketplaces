// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Script} from "forge-std/Script.sol";

/// @notice Marketplace config fields shared by the Deploy and SyncTerms scripts.
abstract contract MarketplaceConfigReader is Script {
    /// @dev The config's optional `onboardingFee: { asset, amount }` (`amount` in base units, as a
    ///      string). Missing, blank or "0" = no fee.
    function _onboardingFee(string memory config)
        internal
        view
        returns (address token, uint256 amount)
    {
        if (!vm.keyExistsJson(config, ".onboardingFee.amount")) return (address(0), 0);
        string memory raw = vm.parseJsonString(config, ".onboardingFee.amount");
        if (bytes(raw).length == 0) return (address(0), 0);
        amount = vm.parseUint(raw);
        if (amount == 0) return (address(0), 0);
        token = vm.parseJsonAddress(config, ".onboardingFee.asset");
    }
}
