// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";
import {SplitterFactory} from "../src/SplitterFactory.sol";
import {MarketplaceConfigReader} from "./MarketplaceConfigReader.sol";

/// @notice Deploys `SplitterFactory` (which deploys its own `RevenueSplitter` implementation)
///         and records the addresses under `deployments/<network>.json`.
///
/// Usage:
///   forge script script/Deploy.s.sol:Deploy \
///     --rpc-url $RPC_URL --broadcast --verify
///
/// Env:
///   PRIVATE_KEY        deployer key (also the default factory owner)
///   MARKETPLACE_CONFIG optional; the marketplace's config file (repo root
///                      marketplace.config.json → "../../marketplace.config.json"). Its `treasury`,
///                      `taxBps`, `factoryOwner` and `onboardingFee` replace the variables below, and the
///                      deployed factory address and block are written back into it, so the
///                      marketplace service picks them up. Must be granted in foundry.toml
///                      `fs_permissions`.
///   TREASURY_ADDRESS   marketplace treasury receiving the tax share (without MARKETPLACE_CONFIG)
///   DEFAULT_TAX_BPS    sales tax in basis points, e.g. 500 = 5% (without MARKETPLACE_CONFIG)
///   FACTORY_OWNER      optional; defaults to the deployer
///   ONBOARDING_FEE_TOKEN / ONBOARDING_FEE  optional seller onboarding fee (ERC-20, base units;
///                      without MARKETPLACE_CONFIG). Unset = no fee.
///   DEPLOYMENT_NAME    optional; output file name, defaults to "base-sepolia"
contract Deploy is Script, MarketplaceConfigReader {
    function run() external {
        uint256 deployerKey = vm.envUint("PRIVATE_KEY");
        string memory configPath = vm.envOr("MARKETPLACE_CONFIG", string(""));
        string memory name = vm.envOr("DEPLOYMENT_NAME", string("base-sepolia"));

        address treasury;
        uint16 defaultTaxBps;
        address feeToken;
        uint256 fee;
        address owner = vm.envOr("FACTORY_OWNER", vm.addr(deployerKey));
        if (bytes(configPath).length > 0) {
            string memory config = vm.readFile(configPath);
            treasury = vm.parseJsonAddress(config, ".treasury");
            defaultTaxBps = uint16(vm.parseJsonUint(config, ".taxBps"));
            // Blank = the deployer (or FACTORY_OWNER).
            if (vm.keyExistsJson(config, ".factoryOwner")) {
                string memory configOwner = vm.parseJsonString(config, ".factoryOwner");
                if (bytes(configOwner).length > 0) owner = vm.parseAddress(configOwner);
            }
            (feeToken, fee) = _onboardingFee(config);
        } else {
            treasury = vm.envAddress("TREASURY_ADDRESS");
            defaultTaxBps = uint16(vm.envUint("DEFAULT_TAX_BPS"));
            feeToken = vm.envOr("ONBOARDING_FEE_TOKEN", address(0));
            fee = vm.envOr("ONBOARDING_FEE", uint256(0));
        }

        // The scan for clone terms (marketplace-service) starts here; the deploy tx lands at or
        // after this block, so starting early is safe.
        uint256 deployBlock = block.number;

        vm.startBroadcast(deployerKey);
        SplitterFactory factory = new SplitterFactory(owner, treasury, defaultTaxBps, feeToken, fee);
        vm.stopBroadcast();

        console2.log("SplitterFactory:", address(factory));
        console2.log("RevenueSplitter implementation:", factory.implementation());

        string memory json = "deployment";
        vm.serializeUint(json, "chainId", block.chainid);
        vm.serializeAddress(json, "factory", address(factory));
        vm.serializeAddress(json, "implementation", factory.implementation());
        vm.serializeAddress(json, "treasury", treasury);
        vm.serializeAddress(json, "owner", owner);
        vm.serializeUint(json, "deployBlock", deployBlock);
        vm.serializeAddress(json, "onboardingFeeToken", feeToken);
        vm.serializeUint(json, "onboardingFee", fee);
        string memory out = vm.serializeUint(json, "defaultTaxBps", defaultTaxBps);

        vm.writeJson(out, string.concat("deployments/", name, ".json"));

        if (bytes(configPath).length > 0) {
            vm.writeJson(
                string.concat('"', vm.toString(address(factory)), '"'), configPath, ".splitterFactory"
            );
            vm.writeJson(vm.toString(deployBlock), configPath, ".splitterFactoryDeployBlock");
            console2.log("Wrote splitterFactory and splitterFactoryDeployBlock to", configPath);
        }
    }
}
