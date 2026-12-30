// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";
import {SplitterFactory} from "../src/SplitterFactory.sol";
import {MarketplaceConfigReader} from "./MarketplaceConfigReader.sol";

/// @notice Applies the marketplace config's `treasury` / `taxBps` / `onboardingFee` to its deployed
///         factory (`splitterFactory`). Sends only the setters whose value differs; does nothing when the
///         factory already matches.
///
///         Clone terms are frozen at creation, so the change applies to sellers who create their
///         clone afterwards. Earlier clones keep paying the old rate and treasury, and the
///         marketplace service keeps accepting their terms (it collects every clone's terms from
///         `SplitterCreated`). A changed onboarding fee likewise applies to clones created afterwards.
///
/// Usage:
///   MARKETPLACE_CONFIG=../../marketplace.config.json PRIVATE_KEY=0x<factory owner> \
///     forge script script/SyncTerms.s.sol:SyncTerms --rpc-url $RPC_URL --broadcast
contract SyncTerms is Script, MarketplaceConfigReader {
    function run() external {
        uint256 ownerKey = vm.envUint("PRIVATE_KEY");
        string memory config = vm.readFile(vm.envString("MARKETPLACE_CONFIG"));
        SplitterFactory factory = SplitterFactory(vm.parseJsonAddress(config, ".splitterFactory"));
        address treasury = vm.parseJsonAddress(config, ".treasury");
        uint16 taxBps = uint16(vm.parseJsonUint(config, ".taxBps"));
        (address feeToken, uint256 fee) = _onboardingFee(config);

        bool treasuryChanged = factory.treasury() != treasury;
        bool taxChanged = factory.defaultTaxBps() != taxBps;
        // Factories deployed before the onboarding fee have no getter: they charge nothing and
        // cannot be given a fee.
        bool feeSupported = true;
        uint256 currentFee;
        try factory.onboardingFee() returns (uint256 f) {
            currentFee = f;
        } catch {
            feeSupported = false;
        }
        require(feeSupported || fee == 0, "Factory predates the onboarding fee: redeploy it to charge one");
        bool feeChanged = feeSupported && (currentFee != fee || (fee > 0 && factory.onboardingFeeToken() != feeToken));
        if (!treasuryChanged && !taxChanged && !feeChanged) {
            console2.log("Factory terms already match the marketplace config");
            return;
        }

        vm.startBroadcast(ownerKey);
        if (treasuryChanged) factory.setTreasury(treasury);
        if (taxChanged) factory.setDefaultTaxBps(taxBps);
        if (feeChanged) factory.setOnboardingFee(feeToken, fee);
        vm.stopBroadcast();

        console2.log("Factory treasury:", factory.treasury());
        console2.log("Factory defaultTaxBps:", factory.defaultTaxBps());
        if (feeSupported) {
            console2.log("Factory onboardingFee:", factory.onboardingFee(), factory.onboardingFeeToken());
        }
    }
}
