// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";
import {SplitterFactory} from "../src/SplitterFactory.sol";

/// @notice Applies the marketplace config's `treasury` / `taxBps` to its deployed factory
///         (`splitterFactory`). Sends only the setters whose value differs; does nothing when the
///         factory already matches.
///
///         Clone terms are frozen at creation, so the change applies to sellers who create their
///         clone afterwards. Earlier clones keep paying the old rate and treasury, and the
///         marketplace service keeps accepting their terms (it collects every clone's terms from
///         `SplitterCreated`).
///
/// Usage:
///   MARKETPLACE_CONFIG=../../marketplace.config.json PRIVATE_KEY=0x<factory owner> \
///     forge script script/SyncTerms.s.sol:SyncTerms --rpc-url $RPC_URL --broadcast
contract SyncTerms is Script {
    function run() external {
        uint256 ownerKey = vm.envUint("PRIVATE_KEY");
        string memory config = vm.readFile(vm.envString("MARKETPLACE_CONFIG"));
        SplitterFactory factory = SplitterFactory(vm.parseJsonAddress(config, ".splitterFactory"));
        address treasury = vm.parseJsonAddress(config, ".treasury");
        uint16 taxBps = uint16(vm.parseJsonUint(config, ".taxBps"));

        bool treasuryChanged = factory.treasury() != treasury;
        bool taxChanged = factory.defaultTaxBps() != taxBps;
        if (!treasuryChanged && !taxChanged) {
            console2.log("Factory terms already match the marketplace config");
            return;
        }

        vm.startBroadcast(ownerKey);
        if (treasuryChanged) factory.setTreasury(treasury);
        if (taxChanged) factory.setDefaultTaxBps(taxBps);
        vm.stopBroadcast();

        console2.log("Factory treasury:", factory.treasury());
        console2.log("Factory defaultTaxBps:", factory.defaultTaxBps());
    }
}
